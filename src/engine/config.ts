import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { backupConfigSchema } from "./backup/config";
import { redisConfigSchema } from "./redis/config";

export const configSchema = z.object({
  root: z.string().optional(),
  role: z.enum(["server", "dev"]).optional(),
  allowDevOnServer: z.boolean().default(false),
  dirs: z.record(z.string(), z.string()).default({}),
  dataDir: z.string().default("data"),
  backup: backupConfigSchema,
  redis: redisConfigSchema,
});

export type CommandConfig = z.infer<typeof configSchema>;

export function loadConfig(file: string, env: Record<string, string | undefined> = process.env): CommandConfig {
  let raw: unknown = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Não foi possível ler ${file}: ${(e as Error).message}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const config = parsed.data;
  if (env.GRAMPLE_ROOT) config.root = env.GRAMPLE_ROOT;
  if (env.GRAMPLE_ROLE === "server" || env.GRAMPLE_ROLE === "dev") config.role = env.GRAMPLE_ROLE;
  if (env.GRAMPLE_ALLOW_DEV_ON_SERVER === "1") config.allowDevOnServer = true;
  if (env.GRAMPLE_DATA_DIR) config.dataDir = env.GRAMPLE_DATA_DIR;
  return config;
}

export function dataFile(config: CommandConfig, base = process.cwd()): string {
  return path.resolve(base, config.dataDir, "command.db");
}
