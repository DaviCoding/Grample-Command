import path from "node:path";
import { exec, type Exec, type RunOptions, type RunResult } from "../host/shell";
import type { ContainerState, Mode } from "../types";
import { composeFiles, type ResolvedStack } from "../manifest/schema";

export interface DockerInfo {
  cli: boolean;
  daemon: boolean;
  serverVersion: string | null;
  composeVersion: string | null;
  error?: string;
}

export interface ComposeTarget {
  cwd: string;
  files: string[];
  project: string;
  profiles: string[];
}

export interface ComposePort {
  host_ip?: string;
  target?: number;
  published?: string | number;
  protocol?: string;
}

export interface ComposeConfig {
  services?: Record<
    string,
    {
      ports?: ComposePort[];
      profiles?: string[];
      container_name?: string;
      volumes?: { type?: string; source?: string; target?: string }[];
    }
  >;
  volumes?: Record<string, { name?: string; external?: boolean } | null>;
}

export type ConfigResult = { ok: true; config: ComposeConfig } | { ok: false; error: string };

export interface DockerPort {
  info(): Promise<DockerInfo>;
  networkExists(name: string): Promise<boolean>;
  networkCreate(name: string): Promise<{ ok: boolean; error?: string }>;
  volumeExists(name: string): Promise<boolean>;
  containers(names: string[]): Promise<Record<string, ContainerState>>;
  composeConfig(target: ComposeTarget): Promise<ConfigResult>;
  compose(target: ComposeTarget, args: string[], options?: RunOptions): Promise<RunResult>;
  composeArgs(target: ComposeTarget, args: string[]): string[];
}

/**
 * Variáveis do processo do Command que NÃO podem vazar para o `docker compose`.
 * O Compose dá prioridade ao ambiente do shell sobre o .env da pasta, então um
 * PORT=4000 herdado do Next sobrescreve o PORT=1000 do backend/.env.
 * `undefined` = remover do ambiente do filho.
 */
export const COMPOSE_ENV: Record<string, undefined> = { PORT: undefined };

export function composeTarget(stack: ResolvedStack, mode: Mode, profiles: string[] = []): ComposeTarget {
  return {
    cwd: stack.cwd,
    files: composeFiles(stack, mode),
    project: stack.project,
    profiles: profiles.filter((p) => stack.optionalProfiles.includes(p)),
  };
}

export function composeArgs(target: ComposeTarget, args: string[]): string[] {
  return [
    "compose",
    "-p",
    target.project,
    ...target.files.flatMap((f) => ["-f", f]),
    ...target.profiles.flatMap((p) => ["--profile", p]),
    ...args,
  ];
}

function missing(name: string): ContainerState {
  return { name, exists: false, status: "missing", health: null, exitCode: null, configFiles: [], image: null };
}

interface InspectItem {
  Name?: string;
  Config?: { Image?: string; Labels?: Record<string, string> | null };
  State?: { Status?: string; ExitCode?: number; Health?: { Status?: string } | null };
}

export function createDocker(run: Exec = exec): DockerPort {
  return {
    async info() {
      const version = await run("docker", ["version", "--format", "{{.Server.Version}}"], { timeoutMs: 15000 });
      if (version.code === 127 || version.code === 126) {
        return { cli: false, daemon: false, serverVersion: null, composeVersion: null, error: version.stderr.trim() };
      }
      const compose = await run("docker", ["compose", "version", "--short"], { timeoutMs: 15000 });
      const composeVersion = compose.code === 0 ? compose.stdout.trim() || null : null;
      if (version.code !== 0) {
        return {
          cli: true,
          daemon: false,
          serverVersion: null,
          composeVersion,
          error: (version.stderr || version.stdout).trim().split("\n")[0],
        };
      }
      return { cli: true, daemon: true, serverVersion: version.stdout.trim(), composeVersion };
    },

    async networkExists(name) {
      return (await run("docker", ["network", "inspect", name], { timeoutMs: 15000 })).code === 0;
    },

    async networkCreate(name) {
      const res = await run("docker", ["network", "create", name], { timeoutMs: 30000 });
      return res.code === 0 ? { ok: true } : { ok: false, error: (res.stderr || res.stdout).trim().split("\n")[0] || `código ${res.code}` };
    },

    async volumeExists(name) {
      return (await run("docker", ["volume", "inspect", name], { timeoutMs: 15000 })).code === 0;
    },

    async containers(names) {
      const result: Record<string, ContainerState> = Object.fromEntries(names.map((n) => [n, missing(n)]));
      if (names.length === 0) return result;
      const res = await run("docker", ["inspect", ...names], { timeoutMs: 20000 });
      let items: InspectItem[] = [];
      try {
        const parsed: unknown = JSON.parse(res.stdout || "[]");
        if (Array.isArray(parsed)) items = parsed as InspectItem[];
      } catch {
        return result;
      }
      for (const item of items) {
        const name = (item.Name ?? "").replace(/^\//, "");
        if (!(name in result)) continue;
        const files = item.Config?.Labels?.["com.docker.compose.project.config_files"];
        result[name] = {
          name,
          exists: true,
          status: item.State?.Status ?? "unknown",
          health: item.State?.Health?.Status ?? null,
          exitCode: item.State?.ExitCode ?? null,
          configFiles: files ? files.split(",") : [],
          image: item.Config?.Image ?? null,
        };
      }
      return result;
    },

    async composeConfig(target) {
      const res = await run("docker", composeArgs(target, ["config", "--format", "json"]), {
        cwd: target.cwd,
        env: COMPOSE_ENV,
        timeoutMs: 30000,
      });
      if (res.code !== 0) return { ok: false, error: (res.stderr || res.stdout).trim() || `exit ${res.code}` };
      try {
        return { ok: true, config: JSON.parse(res.stdout) as ComposeConfig };
      } catch {
        return { ok: false, error: "saída inválida de 'docker compose config'" };
      }
    },

    compose(target, args, options) {
      return run("docker", composeArgs(target, args), { cwd: target.cwd, ...options, env: { ...COMPOSE_ENV, ...options?.env } });
    },

    composeArgs,
  };
}

export function baseName(file: string): string {
  return path.basename(file.replace(/\\/g, "/"));
}
