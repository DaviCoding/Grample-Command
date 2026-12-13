import { z } from "zod";

export const redisConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Padrão: backup.redisContainer, ou grample-redis. */
    container: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).optional(),
    db: z.number().int().min(0).max(15).default(0),
    /** Chaves que começam com algum destes prefixos não podem ser apagadas pelo painel. */
    protectedPrefixes: z.array(z.string().min(1)).default([]),
    maxDeleteKeys: z.number().int().min(1).max(1000).default(200),
  })
  .prefault({});

export type RedisConfig = z.infer<typeof redisConfigSchema>;
