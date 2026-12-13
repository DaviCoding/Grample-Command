import { existsSync } from "node:fs";
import path from "node:path";
import { resolveEncryptionKey, resolveR2 } from "./backup/config";
import { createR2Store } from "./backup/objects";
import { dataFile, loadConfig, type CommandConfig } from "./config";
import { Engine } from "./engine";
import { detectHost, resolveProfile } from "./host/profile";
import type { Role } from "./types";
import { loadManifest } from "./manifest/load";
import { JobStore } from "./store/store";

export interface BootstrapOptions {
  manifestFile?: string;
  configFile?: string;
  root?: string;
  role?: Role;
  cwd?: string;
  persist?: boolean;
}

export async function createEngine(options: BootstrapOptions = {}): Promise<{ engine: Engine; config: CommandConfig }> {
  const cwd = options.cwd ?? process.cwd();
  const envFile = path.resolve(cwd, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const config = loadConfig(path.resolve(cwd, options.configFile ?? "command.config.json"));
  if (options.root) config.root = options.root;
  if (options.role) config.role = options.role;
  const manifest = await loadManifest(path.resolve(cwd, options.manifestFile ?? "grample.manifest.json"), {
    root: config.root,
    dirs: config.dirs,
  });
  const profile = resolveProfile(detectHost(), { role: config.role, allowDevOnServer: config.allowDevOnServer });
  const store = new JobStore(options.persist === false ? ":memory:" : dataFile(config, cwd));
  const credentials = resolveR2(process.env);
  const engine = new Engine({
    manifest,
    profile,
    store,
    redis: config.redis,
    backup: {
      config: config.backup,
      objects: credentials ? createR2Store(credentials) : null,
      key: resolveEncryptionKey(process.env),
    },
  });
  return { engine, config };
}
