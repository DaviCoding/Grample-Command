import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveR2 } from "../engine/backup/config";
import { loadConfig, type CommandConfig } from "../engine/config";
import { createDocker, type DockerInfo, type DockerPort } from "../engine/docker/docker";
import type { Engine } from "../engine/engine";
import { realFs, type FsPort } from "../engine/host/fs";
import { detectHost, realProbe, resolveProfile, type HostInfo, type HostProbe } from "../engine/host/profile";
import { isDevOnly, manifestSchema } from "../engine/manifest/schema";
import { computeStackState } from "../engine/state";
import type { StackState } from "../engine/types";
import type { Home } from "./home";

export type Layout = "v2" | "legacy" | "none";

const LEGACY_FILES = ["docker-compose.command.yml", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "data", "backups", ".claude", ".turbo"]);

export function detectLayout(dir: string, fs: FsPort = realFs): Layout {
  if (fs.exists(path.join(dir, "compose.base.yml"))) return "v2";
  return LEGACY_FILES.some((f) => fs.exists(path.join(dir, f))) ? "legacy" : "none";
}

export interface ManifestStackInfo {
  id: string;
  dir: string;
  project: string;
  devOnly: boolean;
}

export function readManifest(file: string): { network: string; stacks: ManifestStackInfo[] } {
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) {
      return { network: parsed.data.network, stacks: parsed.data.stacks.map((s) => ({ id: s.id, dir: s.dir, project: s.project, devOnly: isDevOnly(s) })) };
    }
  } catch {
    return { network: "grample_net", stacks: [] };
  }
  return { network: "grample_net", stacks: [] };
}

export interface Candidate {
  dir: string;
  layout: Layout;
  score: number;
}

export function discoverStacks(root: string, stacks: ManifestStackInfo[], fs: FsPort = realFs, maxDepth = 3): Record<string, Candidate[]> {
  const found: { rel: string; layout: Layout }[] = [];
  const walk = (abs: string, rel: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: string[];
    try {
      entries = readdirSync(abs, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name))
        .map((e) => e.name);
    } catch {
      return;
    }
    for (const name of entries) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const layout = detectLayout(childAbs, fs);
      if (layout !== "none") found.push({ rel: childRel, layout });
      walk(childAbs, childRel, depth + 1);
    }
  };
  walk(root, "", 1);

  const result: Record<string, Candidate[]> = {};
  for (const stack of stacks) {
    const last = stack.dir.split("/").pop()!.toLowerCase();
    const scored: Candidate[] = [];
    for (const f of found) {
      const base = f.rel.split("/").pop()!.toLowerCase();
      let score = 0;
      if (f.rel === stack.dir) score = 100;
      else if (base === last) score = 80;
      else if (base === stack.id) score = 70;
      else if (f.rel.toLowerCase().endsWith(`/${last}`)) score = 60;
      else if (base.includes(stack.id)) score = 40;
      if (score > 0) scored.push({ dir: f.rel, layout: f.layout, score: score + (f.layout === "v2" ? 5 : 0) });
    }
    result[stack.id] = scored.sort((a, b) => b.score - a.score || a.dir.localeCompare(b.dir)).slice(0, 5);
  }
  return result;
}

export const setupConfigSchema = z.object({
  root: z.string().min(1),
  role: z.enum(["dev", "server"]),
  dirs: z.record(z.string(), z.string().min(1)).default({}),
  allowDevOnServer: z.boolean().default(false),
});

export type SetupConfigInput = z.infer<typeof setupConfigSchema>;

export function saveConfig(home: Home, input: SetupConfigInput): { file: string } {
  const root = path.resolve(input.root);
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`A pasta raiz não existe: ${root}`);
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(readFileSync(home.configFile, "utf8")) as Record<string, unknown>;
  } catch {
    existing = {};
  }
  const next = { ...existing, root, role: input.role, allowDevOnServer: input.allowDevOnServer, dirs: input.dirs };
  mkdirSync(path.dirname(home.configFile), { recursive: true });
  const tmp = `${home.configFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, home.configFile);
  return { file: home.configFile };
}

export interface SetupContext {
  home: Home;
  engine: Engine | null;
  docker?: DockerPort;
  fs?: FsPort;
  probe?: HostProbe;
  env?: Record<string, string | undefined>;
  adminConfigured: boolean;
}

export interface StackReport {
  id: string;
  dir: string;
  resolved: string | null;
  found: boolean;
  layout: Layout;
  envFile: boolean;
  state: StackState | null;
}

export interface SetupReport {
  admin: boolean;
  host: HostInfo;
  profile: { id: string; role: "dev" | "server"; roleSource: "override" | "detected"; allowedModes: string[] };
  docker: DockerInfo;
  network: { name: string; exists: boolean };
  config: { file: string; exists: boolean; value: CommandConfig | null; error: string | null };
  stacks: StackReport[];
  backup: { enabled: boolean; credentials: boolean; encryption: boolean; bucket: string };
}

export async function inspectEnvironment(ctx: SetupContext): Promise<SetupReport> {
  const fs = ctx.fs ?? realFs;
  const env = ctx.env ?? process.env;
  const docker = ctx.docker ?? ctx.engine?.docker ?? createDocker();
  const host = detectHost(ctx.probe ?? realProbe());

  let config: CommandConfig | null = null;
  let configError: string | null = null;
  let configExists = false;
  try {
    configExists = fs.exists(ctx.home.configFile);
    config = loadConfig(ctx.home.configFile, env);
  } catch (e) {
    configError = (e as Error).message;
  }

  const profile = ctx.engine?.profile ?? resolveProfile(host, { role: config?.role, allowDevOnServer: config?.allowDevOnServer });
  const manifest = readManifest(ctx.home.manifestFile);
  const dockerInfo = await docker.info();
  const network = ctx.engine?.manifest.network ?? manifest.network;
  const networkExists = dockerInfo.daemon ? await docker.networkExists(network) : false;

  const states = ctx.engine ? await ctx.engine.status().catch(() => ({})) : {};
  const root = ctx.engine?.manifest.root ?? (config?.root ? path.resolve(config.root) : null);
  const stacks: StackReport[] = manifest.stacks.filter((s) => !s.devOnly || profile.allowedModes.includes("dev")).map((s) => {
    const resolved = ctx.engine
      ? ctx.engine.manifest.stacks.find((x) => x.id === s.id)?.cwd ?? null
      : root
        ? path.resolve(root, config?.dirs[s.id] ?? s.dir)
        : null;
    const found = resolved !== null && fs.exists(resolved);
    return {
      id: s.id,
      dir: config?.dirs[s.id] ?? s.dir,
      resolved,
      found,
      layout: found && resolved ? detectLayout(resolved, fs) : "none",
      envFile: found && resolved ? fs.exists(path.join(resolved, ".env")) : false,
      state: (states as Record<string, StackState>)[s.id] ?? null,
    };
  });

  return {
    admin: ctx.adminConfigured,
    host,
    profile: { id: profile.id, role: profile.role, roleSource: profile.roleSource, allowedModes: profile.allowedModes },
    docker: dockerInfo,
    network: { name: network, exists: networkExists },
    config: { file: ctx.home.configFile, exists: configExists, value: config, error: configError },
    stacks,
    backup: {
      enabled: config?.backup.enabled ?? true,
      credentials: resolveR2(env) !== null,
      encryption: Boolean(env.BACKUP_ENCRYPTION_KEY),
      bucket: env.BACKUP_R2_BUCKET || "database-backups",
    },
  };
}

export async function createNetwork(ctx: SetupContext): Promise<{ ok: boolean; name: string; error?: string }> {
  const docker = ctx.docker ?? ctx.engine?.docker ?? createDocker();
  const name = ctx.engine?.manifest.network ?? readManifest(ctx.home.manifestFile).network;
  if (await docker.networkExists(name)) return { ok: true, name };
  const res = await docker.networkCreate(name);
  return { ...res, name };
}

export { computeStackState };
