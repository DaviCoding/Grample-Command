import path from "node:path";
import { transitive } from "../graph";
import { composeFiles } from "../manifest/schema";
import { isAbsent } from "../plan/planner";
import type { ActionKind, Finding, Mode } from "../types";
import { compareVersions } from "../util";
import type { Guard, GuardContext } from "./types";

const UP: ActionKind[] = ["up", "deploy", "restart", "switch-mode"];
const ALL: ActionKind[] = ["up", "deploy", "restart", "switch-mode", "down", "status"];
const GB = 1024 ** 3;

const block = (guard: string, message: string, extra: Partial<Finding> = {}): Finding => ({
  guard,
  severity: "block",
  message,
  ...extra,
});
const warn = (guard: string, message: string, extra: Partial<Finding> = {}): Finding => ({
  guard,
  severity: "warn",
  message,
  ...extra,
});

function isPublicHost(hostIp: string | undefined): boolean {
  return !hostIp || hostIp === "0.0.0.0" || hostIp === "::" || hostIp === "[::]";
}

function depReady(ctx: GuardContext, stackId: string, containers: string[] | undefined, states: Awaited<ReturnType<GuardContext["facts"]["states"]>>): boolean {
  const state = states[stackId];
  if (!state) return false;
  if (!containers) return state.healthy;
  return containers.every((name) => {
    const c = state.containers[name];
    return c?.status === "running" && (c.health === null || c.health === "healthy");
  });
}

export const osProfile: Guard = {
  id: "os-profile",
  title: "Modo permitido neste ambiente",
  kinds: UP,
  run({ profile, action }) {
    if (!profile.allowedModes.includes(action.mode)) {
      return [
        block("os-profile", `O modo '${action.mode}' não é permitido no perfil ${profile.id}`, {
          hint:
            profile.role === "server"
              ? "Servidor só executa produção. Para liberar dev, defina allowDevOnServer em command.config.json."
              : "Revise o perfil em command.config.json.",
        }),
      ];
    }
    if (profile.discouragedModes.includes(action.mode)) {
      return [warn("os-profile", `O modo '${action.mode}' não é o usual no perfil ${profile.id}`)];
    }
    return [];
  },
};

export const dockerAvailable: Guard = {
  id: "docker-available",
  title: "Docker e Compose disponíveis",
  kinds: ALL,
  async run({ facts, action, targets }) {
    const info = await facts.dockerInfo();
    if (!info.cli) {
      return [block("docker-available", "Docker CLI não encontrado", { hint: "Instale o Docker Desktop (Windows/macOS) ou o Docker Engine (Linux)." })];
    }
    if (!info.daemon) {
      return [block("docker-available", `O daemon do Docker não está acessível${info.error ? `: ${info.error}` : ""}`, { hint: "Inicie o Docker Desktop ou o serviço docker." })];
    }
    if (!info.composeVersion) {
      return [block("docker-available", "Plugin 'docker compose' não encontrado", { hint: "Instale o Docker Compose v2." })];
    }
    const out: Finding[] = [];
    if (compareVersions(info.composeVersion, "2.0.0") < 0) {
      out.push(block("docker-available", `Compose ${info.composeVersion} é antigo; é necessário v2`));
    } else if (action.mode === "dev" && action.kind !== "down" && action.kind !== "status") {
      const needsWatch = targets.some((id) => facts.stack(id).watch);
      if (needsWatch && compareVersions(info.composeVersion, "2.22.0") < 0) {
        out.push(block("docker-available", `'compose watch' exige Compose 2.22+ (atual ${info.composeVersion})`));
      }
    }
    return out;
  },
};

export const networkExists: Guard = {
  id: "network-exists",
  title: "Rede compartilhada existe",
  kinds: UP,
  async run({ docker, manifest }) {
    if (await docker.networkExists(manifest.network)) return [];
    return [block("network-exists", `A rede '${manifest.network}' não existe`, { hint: `docker network create ${manifest.network}` })];
  },
};

export const stackFiles: Guard = {
  id: "stack-files",
  title: "Pastas e arquivos compose presentes",
  kinds: [...UP, "down"],
  async run({ facts, fs, targets, action }) {
    const out: Finding[] = [];
    const states = action.kind === "down" ? await facts.states() : {};
    for (const id of targets) {
      if (action.kind === "down" && isAbsent(states[id])) continue;
      const s = facts.stack(id);
      if (!fs.exists(s.cwd)) {
        out.push(block("stack-files", `Pasta não encontrada: ${s.cwd}`, { stack: id, hint: "Ajuste 'dirs' em command.config.json." }));
        continue;
      }
      for (const f of composeFiles(s, action.mode)) {
        if (!fs.exists(path.join(s.cwd, f))) out.push(block("stack-files", `Arquivo ausente: ${f}`, { stack: id }));
      }
    }
    return out;
  },
};

export const composeValid: Guard = {
  id: "compose-valid",
  title: "Compose válido",
  kinds: UP,
  async run({ facts, fs, targets, action }) {
    const out: Finding[] = [];
    for (const id of targets) {
      const s = facts.stack(id);
      if (!fs.exists(s.cwd) || composeFiles(s, action.mode).some((f) => !fs.exists(path.join(s.cwd, f)))) continue;
      const res = await facts.config(id, action.mode, action.profiles ?? []);
      if (!res.ok) out.push(block("compose-valid", res.error.slice(0, 300), { stack: id }));
    }
    return out;
  },
};

export const envRequired: Guard = {
  id: "env-required",
  title: "Variáveis de ambiente presentes",
  kinds: UP,
  run({ facts, targets }) {
    const out: Finding[] = [];
    for (const id of targets) {
      const s = facts.stack(id);
      const env = facts.env(id);
      if (!env.found) {
        if (s.requiredEnv.length > 0 || env.exampleKeys.length > 0) {
          out.push(block("env-required", `Arquivo ${s.envFile} não encontrado`, { stack: id, hint: `Copie .env.example para ${s.envFile} e preencha.` }));
        }
        continue;
      }
      const empty = s.requiredEnv.filter((k) => !env.values[k]);
      if (empty.length) out.push(block("env-required", `Variáveis vazias ou ausentes: ${empty.join(", ")}`, { stack: id }));
      const absent = env.exampleKeys.filter((k) => !(k in env.values) && !s.requiredEnv.includes(k));
      if (absent.length) {
        out.push(warn("env-required", `Chaves do .env.example ausentes no ${s.envFile}: ${absent.slice(0, 10).join(", ")}${absent.length > 10 ? "…" : ""}`, { stack: id }));
      }
    }
    return out;
  },
};

export const modeExclusive: Guard = {
  id: "mode-exclusive",
  title: "Um modo por stack",
  kinds: ["up", "deploy", "restart"],
  async run({ facts, targets, action }) {
    const states = await facts.states();
    const out: Finding[] = [];
    for (const id of targets) {
      const st = states[id];
      if (st && st.status !== "down" && st.mode && st.mode !== action.mode) {
        out.push(block("mode-exclusive", `A stack está rodando em '${st.mode}' e foi pedido '${action.mode}'`, { stack: id, hint: "Use switch-mode para trocar de modo." }));
      }
    }
    return out;
  },
};

export const depsHealthy: Guard = {
  id: "deps-healthy",
  title: "Dependências saudáveis",
  kinds: UP,
  async run(ctx) {
    const states = await ctx.facts.states();
    const out: Finding[] = [];
    for (const id of ctx.targets) {
      for (const dep of ctx.facts.stack(id).dependsOn) {
        if (ctx.targets.includes(dep.stack)) continue;
        if (depReady(ctx, dep.stack, dep.containers, states)) continue;
        const detail = `'${id}' depende de '${dep.stack}', que não está saudável`;
        out.push(
          dep.type === "hard"
            ? block("deps-healthy", detail, { stack: id, hint: `Suba '${dep.stack}' antes ou use --with-deps.` })
            : warn("deps-healthy", detail, { stack: id }),
        );
      }
    }
    return out;
  },
};

export const dependentsStopped: Guard = {
  id: "dependents-stopped",
  title: "Dependentes parados antes de derrubar",
  kinds: ["down"],
  async run({ facts, manifest, targets }) {
    const states = await facts.states();
    const out: Finding[] = [];
    for (const id of targets) {
      for (const kind of ["hard", "soft"] as const) {
        for (const dep of transitive(manifest.stacks, id, "dependents", [kind])) {
          if (targets.includes(dep)) continue;
          if (states[dep] && states[dep].status !== "down") {
            const msg = `'${dep}' está rodando e depende de '${id}'`;
            out.push(
              kind === "hard"
                ? block("dependents-stopped", msg, { stack: id, hint: "Use --with-dependents para derrubar em cascata." })
                : warn("dependents-stopped", msg, { stack: id }),
            );
          }
        }
      }
    }
    return out;
  },
};

export const portsPublic: Guard = {
  id: "ports-public",
  title: "Nenhuma porta pública indevida",
  kinds: UP,
  async run({ facts, profile, targets, action }) {
    if (profile.role !== "server" || action.mode !== "prod") return [];
    const out: Finding[] = [];
    for (const id of targets) {
      const s = facts.stack(id);
      const res = await facts.config(id, action.mode, action.profiles ?? []);
      if (!res.ok) continue;
      for (const [service, def] of Object.entries(res.config.services ?? {})) {
        for (const p of def.ports ?? []) {
          const published = Number(p.published);
          if (!published || !isPublicHost(p.host_ip)) continue;
          if (!s.publicPorts.includes(published)) {
            out.push(block("ports-public", `${service} publica a porta ${published} em todas as interfaces`, { stack: id, hint: "Remova 'ports' ou ligue em 127.0.0.1." }));
          }
        }
      }
    }
    return out;
  },
};

export const volumesExternal: Guard = {
  id: "volumes-external",
  title: "Volumes de dados externos e existentes",
  kinds: UP,
  async run({ facts, docker, targets, action }) {
    if (action.mode !== "prod") return [];
    const out: Finding[] = [];
    for (const id of targets) {
      const s = facts.stack(id);
      if (!s.stateful) continue;
      const res = await facts.config(id, action.mode, action.profiles ?? []);
      if (!res.ok) continue;
      for (const [key, vol] of Object.entries(res.config.volumes ?? {})) {
        if (vol?.external) {
          const name = vol.name ?? key;
          if (!(await docker.volumeExists(name))) {
            out.push(block("volumes-external", `Volume externo '${name}' não existe`, { stack: id, hint: "Não crie um volume novo: o banco subiria vazio. Restaure o volume correto." }));
          }
        } else {
          out.push(warn("volumes-external", `Volume de dados '${key}' não é externo`, { stack: id }));
        }
      }
    }
    return out;
  },
};

export const destructiveVolumes: Guard = {
  id: "destructive-volumes",
  title: "Proteção contra remoção de volumes",
  kinds: ["down"],
  async run({ facts, profile, targets, action }) {
    if (!action.removeVolumes) return [];
    const stateful = targets.filter((id) => facts.stack(id).stateful);
    if (stateful.length) {
      return [block("destructive-volumes", `Remover volumes de stacks com dados é bloqueado: ${stateful.join(", ")}`)];
    }
    if (profile.role === "server") return [block("destructive-volumes", "Remover volumes é bloqueado no servidor")];
    return [warn("destructive-volumes", "Os volumes das stacks serão removidos")];
  },
};

export const sharedEnv: Guard = {
  id: "shared-env",
  title: "Variáveis compartilhadas consistentes",
  kinds: UP,
  run({ manifest, facts, targets }) {
    const out: Finding[] = [];
    for (const rule of manifest.sharedEnv) {
      if (!rule.stacks.some((id) => targets.includes(id))) continue;
      const values = new Map<string, string>();
      for (const id of rule.stacks) {
        const v = facts.env(id).values[rule.key];
        if (v) values.set(id, v);
        else if (targets.includes(id)) out.push(block("shared-env", `${rule.key} ausente em '${id}'`, { stack: id }));
      }
      if (new Set(values.values()).size > 1) {
        out.push(block("shared-env", `${rule.key} difere entre ${[...values.keys()].join(", ")}`));
      }
      if (rule.minLength) {
        for (const [id, v] of values) {
          if (v.length < rule.minLength) out.push(block("shared-env", `${rule.key} em '${id}' tem menos de ${rule.minLength} caracteres`, { stack: id }));
        }
      }
    }
    return out;
  },
};

export const diskSpace: Guard = {
  id: "disk-space",
  title: "Espaço em disco",
  kinds: ["up", "deploy", "switch-mode"],
  run({ fs, manifest }) {
    const free = fs.freeBytes(manifest.root);
    if (free === null) return [];
    const gb = (free / GB).toFixed(1);
    if (free < 5 * GB) return [block("disk-space", `Apenas ${gb} GB livres`, { hint: "Libere espaço (docker builder prune) antes de construir imagens." })];
    if (free < 10 * GB) return [warn("disk-space", `Apenas ${gb} GB livres`)];
    return [];
  },
};

export const backupRecent: Guard = {
  id: "backup-recent",
  title: "Backup recente antes de migrar em produção",
  kinds: ["up", "deploy", "switch-mode"],
  run({ backup, profile, action, targets, facts }) {
    if (!backup || !backup.enabled) return [];
    if (profile.role !== "server" || action.mode !== "prod") return [];
    if (!targets.some((id) => facts.stack(id).oneShot.length > 0)) return [];
    if (!backup.configured) {
      return [warn("backup-recent", "Backup habilitado, mas as credenciais do R2 não estão configuradas", { hint: "Defina BACKUP_R2_ACCOUNT_ID, BACKUP_R2_ACCESS_KEY_ID e BACKUP_R2_SECRET_ACCESS_KEY." })];
    }
    if (backup.requireRecentMs <= 0) return [];
    if (backup.lastSuccessAt === null) {
      return [block("backup-recent", "Nenhum backup registrado", { hint: "Rode: pnpm cli backup run" })];
    }
    const age = backup.now - backup.lastSuccessAt;
    if (age > backup.requireRecentMs) {
      return [block("backup-recent", `O último backup bem-sucedido tem ${Math.round(age / 3_600_000)} h`, { hint: "Rode: pnpm cli backup run" })];
    }
    return [];
  },
};

export const builtinGuards: Guard[] = [
  osProfile,
  dockerAvailable,
  networkExists,
  stackFiles,
  composeValid,
  envRequired,
  sharedEnv,
  modeExclusive,
  depsHealthy,
  dependentsStopped,
  portsPublic,
  volumesExternal,
  destructiveVolumes,
  diskSpace,
  backupRecent,
];

export function isMode(value: string): value is Mode {
  return value === "dev" || value === "prod";
}
