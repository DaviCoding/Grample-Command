import { z } from "zod";

export const actionSchema = z.object({
  kind: z.enum(["up", "deploy", "down", "restart", "switch-mode"]),
  stacks: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)]),
  mode: z.enum(["dev", "prod"]),
  withDeps: z.boolean().optional(),
  withDependents: z.boolean().optional(),
  profiles: z.array(z.string()).optional(),
  removeVolumes: z.boolean().optional(),
});

export const passwordSchema = z.object({ password: z.string().min(1).max(256) });
export const adminSchema = z.object({ token: z.string().min(1).max(256), password: z.string().min(1).max(256) });
export const rootSchema = z.object({ root: z.string().min(1) });
export const pruneSchema = z.object({ dryRun: z.boolean().default(false) });

export const toolActionSchema = z.object({ id: z.string().min(1).max(64), action: z.enum(["start", "stop"]) });
export const redisDeleteSchema = z.object({
  keys: z.array(z.string().min(1).max(1024)).min(1).max(1000),
  password: z.string().min(1).max(256),
});

export const maintenanceSchema = z.object({
  action: z.enum(["on", "off"]),
  scope: z.enum(["frontend", "full"]).optional(),
  password: z.string().min(1).max(256),
});
