import { z } from "zod";
import { isValidTimeZone } from "./time";

export const backupConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    prefix: z.string().optional(),
    scheduleOnDev: z.boolean().default(false),
    timezone: z.string().refine(isValidTimeZone, "fuso horário inválido").default("America/Recife"),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM").default("03:00"),
    retention: z
      .object({
        daily: z.number().int().min(1).default(7),
        weekly: z.number().int().min(1).default(4),
        monthly: z.number().int().min(1).default(12),
      })
      .prefault({}),
    postgresContainer: z.string().default("grample-postgres"),
    redisContainer: z.string().nullable().default("grample-redis"),
    requireRecentHours: z.number().min(0).default(26),
    retryMinutes: z.number().int().positive().default(15),
  })
  .prefault({});

export type BackupConfig = z.infer<typeof backupConfigSchema>;

export interface R2Credentials {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
}

export function resolveR2(env: Record<string, string | undefined>): R2Credentials | null {
  const accountId = env.BACKUP_R2_ACCOUNT_ID;
  const accessKeyId = env.BACKUP_R2_ACCESS_KEY_ID;
  const secretAccessKey = env.BACKUP_R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) return null;
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket: env.BACKUP_R2_BUCKET || "database-backups",
    endpoint: env.BACKUP_R2_ENDPOINT || `https://${accountId}.r2.cloudflarestorage.com`,
  };
}

export function resolveEncryptionKey(env: Record<string, string | undefined>): Buffer | null {
  const raw = env.BACKUP_ENCRYPTION_KEY;
  if (!raw) return null;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY deve ser 32 bytes em base64. Gere uma com: node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\" ou deixe a variável vazia para não criptografar.");
  return key;
}
