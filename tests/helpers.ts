import type { ComposeTarget, ConfigResult, DockerInfo, DockerPort } from "../src/engine/docker/docker";
import { composeArgs } from "../src/engine/docker/docker";
import { Engine, type EngineBackupOptions } from "../src/engine/engine";
import type { FsPort } from "../src/engine/host/fs";
import { resolveProfile, type Profile } from "../src/engine/host/profile";
import type { ProcInfo, ProcessTools } from "../src/engine/host/processes";
import type { Exec, RunOptions, RunResult } from "../src/engine/host/shell";
import type { RedisConfig } from "../src/engine/redis/config";
import { parseManifest } from "../src/engine/manifest/load";
import type { ResolvedManifest } from "../src/engine/manifest/schema";
import { Supervisor, type ManagedProcess, type SpawnFn } from "../src/engine/run/supervisor";
import { JobStore } from "../src/engine/store/store";
import type { ContainerState } from "../src/engine/types";
import manifestJson from "../grample.manifest.json";

export const GB = 1024 ** 3;
export const TOKEN = "t".repeat(40);

export function manifest(root = "/apps"): ResolvedManifest {
  return parseManifest(manifestJson, { root });
}

export function profile(role: "server" | "dev", options: { os?: "linux" | "windows" | "macos"; allowDevOnServer?: boolean } = {}): Profile {
  return resolveProfile({ os: options.os ?? (role === "server" ? "linux" : "windows"), arch: "x64", runtime: "host", wsl: false }, { role, allowDevOnServer: options.allowDevOnServer });
}

const norm = (p: string) => p.replace(/\\/g, "/");

export class FakeFs implements FsPort {
  files = new Map<string, string>();
  free: number | null = 100 * GB;
  exists(p: string): boolean {
    const n = norm(p);
    if (this.files.has(n)) return true;
    return [...this.files.keys()].some((k) => k.startsWith(n.endsWith("/") ? n : `${n}/`));
  }
  read(p: string): string | null {
    return this.files.get(norm(p)) ?? null;
  }
  freeBytes(): number | null {
    return this.free;
  }
  set(p: string, content = ""): this {
    this.files.set(norm(p), content);
    return this;
  }
}

export function seedFs(m: ResolvedManifest, fs = new FakeFs()): FakeFs {
  for (const s of m.stacks) {
    for (const f of [...s.files.dev, ...(s.files.prod ?? [])]) fs.set(`${s.cwd}/${f}`);
    const lines = s.requiredEnv.map((k) => `${k}=${k === "REDIS_PASSWORD" ? TOKEN : "valor"}`);
    fs.set(`${s.cwd}/${s.envFile}`, lines.join("\n"));
  }
  return fs;
}

export class FakeDocker implements DockerPort {
  infoValue: DockerInfo = { cli: true, daemon: true, serverVersion: "28.0.0", composeVersion: "2.40.0" };
  networks = new Set<string>(["grample_net"]);
  volumes = new Set<string>();
  states = new Map<string, Partial<ContainerState>>();
  configs = new Map<string, ConfigResult>();
  calls: { cwd: string; args: string[] }[] = [];
  handler?: (target: ComposeTarget, args: string[], options?: RunOptions) => Promise<Partial<RunResult> | void> | Partial<RunResult> | void;

  async info() {
    return this.infoValue;
  }
  async networkExists(name: string) {
    return this.networks.has(name);
  }
  async networkCreate(name: string) {
    if (this.networkCreateError) return { ok: false, error: this.networkCreateError };
    this.networks.add(name);
    return { ok: true };
  }
  networkCreateError: string | null = null;
  async volumeExists(name: string) {
    return this.volumes.has(name);
  }
  async containers(names: string[]) {
    return Object.fromEntries(
      names.map((name) => {
        const s = this.states.get(name);
        const base: ContainerState = { name, exists: false, status: "missing", health: null, exitCode: null, configFiles: [], image: null };
        return [name, s ? { ...base, exists: true, status: "running", ...s } : base];
      }),
    );
  }
  async composeConfig(target: ComposeTarget): Promise<ConfigResult> {
    const key = `${target.project}:${target.files.some((f) => f.includes("dev")) ? "dev" : "prod"}`;
    return this.configs.get(key) ?? { ok: true, config: { services: {}, volumes: {} } };
  }
  async compose(target: ComposeTarget, args: string[], options?: RunOptions): Promise<RunResult> {
    this.calls.push({ cwd: target.cwd, args: composeArgs(target, args) });
    const out = (await this.handler?.(target, args, options)) ?? {};
    return { code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...out };
  }
  composeArgs(target: ComposeTarget, args: string[]) {
    return composeArgs(target, args);
  }
  up(...names: string[]) {
    for (const n of names) this.states.set(n, { status: "running", health: "healthy" });
  }
  upIn(mode: "dev" | "prod", ...names: string[]) {
    for (const n of names) this.states.set(n, { status: "running", health: "healthy", configFiles: [`/apps/x/compose.base.yml`, `/apps/x/compose.${mode}.yml`] });
  }
}

export class FakeProcesses implements ProcessTools {
  selfPid = 5000;
  procs: ProcInfo[] = [];
  killed: number[] = [];
  aliveSet = new Set<number>();
  async list(): Promise<ProcInfo[]> {
    return this.procs;
  }
  async kill(pid: number): Promise<void> {
    this.killed.push(pid);
    this.procs = this.procs.filter((p) => p.pid !== pid);
  }
  alive(pid: number): boolean {
    return this.aliveSet.has(pid);
  }
}

export interface SpawnPlan {
  mode: "stay" | "exit";
  lines?: string[];
}

export function fakeSpawn(behavior: "stay" | "exit" | SpawnPlan[]) {
  const plans: SpawnPlan[] = Array.isArray(behavior) ? [...behavior] : [{ mode: behavior }];
  const spawned: { cmd: string; args: string[]; cwd?: string; proc: ManagedProcess }[] = [];
  const spawnFn: SpawnFn = (cmd, args, options) => {
    const plan = plans.length > 1 ? plans.shift()! : plans[0]!;
    const lineCbs: ((l: string) => void)[] = [];
    const exitCbs: ((c: number | null) => void)[] = [];
    let alive = true;
    const proc: ManagedProcess = {
      kill: () => {
        if (!alive) return;
        alive = false;
        for (const cb of exitCbs) cb(0);
      },
      onExit: (cb) => exitCbs.push(cb),
      onLine: (cb) => lineCbs.push(cb),
    };
    spawned.push({ cmd, args, cwd: options.cwd, proc });
    queueMicrotask(() => {
      for (const line of plan.lines ?? ["watch iniciado"]) for (const cb of lineCbs) cb(line);
      if (plan.mode === "exit") {
        alive = false;
        for (const cb of exitCbs) cb(1);
      }
    });
    return proc;
  };
  return { spawned, supervisor: new Supervisor(spawnFn) };
}

export function makeEngine(options: { role?: "server" | "dev"; docker?: FakeDocker; fs?: FakeFs; supervisor?: Supervisor; processes?: FakeProcesses; allowDevOnServer?: boolean; free?: number | null; backup?: EngineBackupOptions; exec?: Exec; redis?: RedisConfig } = {}) {
  const m = manifest();
  const docker = options.docker ?? new FakeDocker();
  const fs = options.fs ?? seedFs(m);
  if (options.free !== undefined) fs.free = options.free;
  let clock = 0;
  const engine = new Engine({
    manifest: m,
    profile: profile(options.role ?? "dev", { allowDevOnServer: options.allowDevOnServer }),
    docker,
    fs,
    store: new JobStore(),
    supervisor: options.supervisor ?? fakeSpawn("stay").supervisor,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    processes: options.processes ?? new FakeProcesses(),
    pollMs: 1000,
    backup: options.backup,
    exec: options.exec,
    redis: options.redis,
  });
  return { engine, docker, fs, manifest: m, clock: () => clock };
}
