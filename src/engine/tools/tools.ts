import { composeTarget, type ComposeConfig, type DockerPort } from "../docker/docker";
import type { ResolvedManifest } from "../manifest/schema";
import type { LockManager } from "../run/locks";
import type { JobStore } from "../store/store";
import type { Mode, StackState } from "../types";
import { tail } from "../util";

export type ToolState = "running" | "stopped" | "starting" | "stopping" | "unavailable";

export interface ToolStatus {
  id: string;
  label: string;
  stack: string;
  profile: string;
  service: string | null;
  container: string | null;
  url: string | null;
  state: ToolState;
  detail: string | null;
  lastError: string | null;
  lastLog: string[];
}

export interface ToolResult {
  ok: boolean;
  error?: string;
  log: string[];
}

export interface ToolsDeps {
  manifest: ResolvedManifest;
  docker: DockerPort;
  states: () => Promise<Record<string, StackState>>;
  store: JobStore;
  locks: LockManager;
  role: "server" | "dev";
  defaultMode: Mode;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  startTimeoutSec?: number;
}

interface Resolved {
  service: string;
  container: string;
  url: string | null;
  publicPorts: number[];
  mode: Mode;
}

type ResolveResult = { ok: true; value: Resolved } | { ok: false; error: string };

const CACHE_MS = 60_000;
const isPublicHost = (ip: string | undefined) => !ip || ip === "0.0.0.0" || ip === "::" || ip === "[::]";

export function pickService(config: ComposeConfig, tool: { id: string; profile: string; service?: string }): { ok: true; name: string } | { ok: false; error: string } {
  const all = Object.entries(config.services ?? {}).filter(([, def]) => def.profiles?.includes(tool.profile));
  if (all.length === 0) return { ok: false, error: `Nenhum serviço usa o profile '${tool.profile}' no Compose` };
  const wanted = tool.service ?? tool.id;
  const hit =
    all.find(([name]) => name === wanted) ??
    all.find(([name]) => name.toLowerCase().includes(tool.id.toLowerCase())) ??
    all.find(([, def]) => def.container_name?.toLowerCase().includes(tool.id.toLowerCase())) ??
    (all.length === 1 ? all[0] : undefined);
  if (!hit) return { ok: false, error: `Não foi possível escolher o serviço de '${tool.id}'. Defina "service" em tools. Candidatos: ${all.map(([n]) => n).join(", ")}` };
  return { ok: true, name: hit[0] };
}

export class ToolsService {
  private readonly busy = new Map<string, "starting" | "stopping">();
  private readonly last = new Map<string, { error: string | null; log: string[] }>();
  private readonly cache = new Map<string, { at: number; value: ResolveResult }>();

  constructor(private readonly deps: ToolsDeps) {}

  get ids(): string[] {
    return this.deps.manifest.tools.map((t) => t.id);
  }

  private tool(id: string) {
    const t = this.deps.manifest.tools.find((x) => x.id === id);
    if (!t) throw new Error(`Ferramenta desconhecida: ${id}`);
    return t;
  }

  private async resolve(id: string, mode: Mode): Promise<ResolveResult> {
    const key = `${id}:${mode}`;
    const hit = this.cache.get(key);
    if (hit && this.deps.now() - hit.at < CACHE_MS) return hit.value;
    const value = await this.doResolve(id, mode);
    this.cache.set(key, { at: this.deps.now(), value });
    return value;
  }

  private async doResolve(id: string, mode: Mode): Promise<ResolveResult> {
    const tool = this.tool(id);
    const stack = this.deps.manifest.stacks.find((s) => s.id === tool.stack)!;
    const cfg = await this.deps.docker.composeConfig(composeTarget(stack, mode, [tool.profile]));
    if (!cfg.ok) return { ok: false, error: `docker compose config falhou: ${tail(cfg.error, 3)}` };
    const picked = pickService(cfg.config, tool);
    if (!picked.ok) return picked;
    const def = cfg.config.services![picked.name]!;
    const ports = (def.ports ?? []).filter((p) => Number(p.published));
    const first = ports[0];
    const host = first && !isPublicHost(first.host_ip) ? first.host_ip : "127.0.0.1";
    return {
      ok: true,
      value: {
        service: picked.name,
        container: def.container_name ?? `${stack.project}-${picked.name}-1`,
        url: tool.url ?? (first ? `http://${host}:${first.published}` : null),
        publicPorts: ports.filter((p) => isPublicHost(p.host_ip)).map((p) => Number(p.published)),
        mode,
      },
    };
  }

  private modeOf(state: StackState | undefined): Mode {
    return state?.mode ?? this.deps.defaultMode;
  }

  async list(): Promise<ToolStatus[]> {
    const tools = this.deps.manifest.tools;
    if (tools.length === 0) return [];
    const states = await this.deps.states();
    const out: ToolStatus[] = [];
    for (const tool of tools) {
      const base: ToolStatus = {
        id: tool.id,
        label: tool.label,
        stack: tool.stack,
        profile: tool.profile,
        service: null,
        container: null,
        url: null,
        state: "unavailable",
        detail: null,
        lastError: this.last.get(tool.id)?.error ?? null,
        lastLog: this.last.get(tool.id)?.log ?? [],
      };
      const resolved = await this.resolve(tool.id, this.modeOf(states[tool.stack]));
      if (!resolved.ok) {
        out.push({ ...base, detail: resolved.error });
        continue;
      }
      const r = resolved.value;
      const c = (await this.deps.docker.containers([r.container]))[r.container];
      const running = c?.exists === true && c.status === "running";
      const busy = this.busy.get(tool.id);
      out.push({
        ...base,
        service: r.service,
        container: r.container,
        url: r.url,
        state: busy ?? (running ? "running" : "stopped"),
        detail: running && c?.health && c.health !== "healthy" ? `saúde: ${c.health}` : null,
      });
    }
    return out;
  }

  /** Containers já descobertos (cache), para as métricas incluírem a ferramenta. */
  knownContainers(): string[] {
    return [...this.cache.values()].flatMap((c) => (c.value.ok ? [c.value.value.container] : []));
  }

  isBusy(id: string): boolean {
    return this.busy.has(id);
  }

  async start(id: string, actor: string): Promise<ToolResult> {
    return this.run(id, actor, "starting");
  }

  async stop(id: string, actor: string): Promise<ToolResult> {
    return this.run(id, actor, "stopping");
  }

  private async run(id: string, actor: string, kind: "starting" | "stopping"): Promise<ToolResult> {
    const { store, now } = this.deps;
    const log: string[] = [];
    const finish = (result: ToolResult): ToolResult => {
      this.last.set(id, { error: result.ok ? null : (result.error ?? "falhou"), log: log.slice(-40) });
      this.busy.delete(id);
      store.audit({ ts: now(), actor, event: `tool.${kind === "starting" ? "start" : "stop"}`, detail: { tool: id, ok: result.ok, error: result.error ?? null } });
      return result;
    };
    if (this.busy.has(id)) return { ok: false, error: "Já existe uma operação em andamento para esta ferramenta", log };
    this.busy.set(id, kind);
    let owner: string | null = null;
    try {
      const tool = this.tool(id);
      const info = await this.deps.docker.info();
      if (!info.cli || !info.daemon) return finish({ ok: false, error: `Docker indisponível${info.error ? `: ${info.error}` : ""}`, log });
      const states = await this.deps.states();
      const state = states[tool.stack];
      if (kind === "starting" && (!state || state.status === "down")) {
        return finish({ ok: false, error: `A stack '${tool.stack}' precisa estar no ar antes de subir ${tool.label}`, log });
      }
      const mode = this.modeOf(state);
      const resolved = await this.resolve(id, mode);
      if (!resolved.ok) return finish({ ok: false, error: resolved.error, log });
      const r = resolved.value;
      if (kind === "starting" && this.deps.role === "server" && mode === "prod" && r.publicPorts.length > 0) {
        return finish({ ok: false, error: `${tool.label} publicaria a porta ${r.publicPorts.join(", ")} em todas as interfaces. Ligue em 127.0.0.1 no Compose.`, log });
      }
      owner = `tool-${id}-${now()}`;
      const lock = this.deps.locks.acquire([tool.stack], owner);
      if (!lock.ok) {
        owner = null;
        return finish({ ok: false, error: `A stack '${tool.stack}' está em outra operação`, log });
      }
      const stack = this.deps.manifest.stacks.find((s) => s.id === tool.stack)!;
      const target = composeTarget(stack, mode, [tool.profile]);
      const onLine = (line: string) => {
        log.push(line);
        if (log.length > 200) log.shift();
      };
      const args = kind === "starting" ? ["up", "-d", r.service] : ["rm", "-s", "-f", r.service];
      const res = await this.deps.docker.compose(target, args, { timeoutMs: (kind === "starting" ? 600 : 120) * 1000, onLine });
      if (res.code !== 0) {
        return finish({ ok: false, error: res.timedOut ? "tempo esgotado" : tail(res.stderr || res.stdout, 6) || `código ${res.code}`, log });
      }
      if (kind === "starting") {
        const deadline = now() + (this.deps.startTimeoutSec ?? 90) * 1000;
        for (;;) {
          const c = (await this.deps.docker.containers([r.container]))[r.container];
          if (c?.status === "running" && (c.health === null || c.health === "healthy")) break;
          if (c && (c.status === "exited" || c.status === "dead" || c.health === "unhealthy")) {
            return finish({ ok: false, error: `${tool.label} não ficou saudável (${c.status}${c.health ? `/${c.health}` : ""})`, log });
          }
          if (now() >= deadline) return finish({ ok: false, error: `tempo esgotado aguardando ${tool.label}`, log });
          await this.deps.sleep(1500);
        }
      }
      return finish({ ok: true, log });
    } catch (e) {
      return finish({ ok: false, error: (e as Error).message, log });
    } finally {
      if (owner) this.deps.locks.release(owner);
    }
  }
}
