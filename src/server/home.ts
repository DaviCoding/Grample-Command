import path from "node:path";

export interface Home {
  root: string;
  dataDir: string;
  configFile: string;
  manifestFile: string;
  authFile: string;
  secretFile: string;
  setupTokenFile: string;
}

export function resolveHome(env: Record<string, string | undefined> = process.env): Home {
  const root = path.resolve(env.COMMAND_HOME || process.cwd());
  const dataDir = path.resolve(root, env.GRAMPLE_DATA_DIR || "data");
  return {
    root,
    dataDir,
    configFile: path.join(root, "command.config.json"),
    manifestFile: path.join(root, "grample.manifest.json"),
    authFile: path.join(dataDir, "auth.json"),
    secretFile: path.join(dataDir, "session-secret"),
    setupTokenFile: path.join(dataDir, "setup-token"),
  };
}
