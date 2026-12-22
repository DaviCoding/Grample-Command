import { z } from "zod";

const containerName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const stackId = z.string().regex(/^[a-z][a-z0-9-]*$/);

const dependency = z.object({
  stack: stackId,
  containers: z.array(containerName).optional(),
  type: z.enum(["hard", "soft"]),
});

const stack = z.object({
  id: stackId,
  project: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  dir: z.string().min(1),
  files: z.object({
    dev: z.array(z.string().min(1)).min(1),
    /** Sem `prod`, a stack é só de desenvolvimento: nunca sobe em prod e não aparece em servidor. */
    prod: z.array(z.string().min(1)).min(1).optional(),
  }),
  containers: z.array(containerName).min(1),
  oneShot: z.array(z.string()).default([]),
  optionalProfiles: z.array(z.string()).default([]),
  stateful: z.boolean().default(false),
  watch: z.boolean().default(false),
  dependsOn: z.array(dependency).default([]),
  envFile: z.string().default(".env"),
  requiredEnv: z.array(z.string()).default([]),
  publicPorts: z.array(z.number().int().positive()).default([]),
  healthTimeoutSec: z.number().int().positive().default(120),
});

const tool = z.object({
  id: stackId,
  label: z.string().min(1),
  stack: stackId,
  /** Profile do Compose que liga a ferramenta (precisa estar em optionalProfiles da stack). */
  profile: z.string().min(1),
  /** Serviço do Compose; se omitido, procura pelo id dentro do profile. */
  service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).optional(),
  /** Sobrescreve o endereço detectado pela porta publicada. */
  url: z.string().url().optional(),
});

const sharedEnv = z.object({
  key: z.string().min(1),
  stacks: z.array(stackId).min(2),
  minLength: z.number().int().positive().optional(),
});

const maintenance = z.object({
  /** Stack que tem a página de manutenção (normalmente o frontend). */
  page: stackId,
  /** Compose de cada variante. Não inclua o compose base: ele traz o .env e os segredos. */
  files: z.object({
    maintenance: z.array(z.string().min(1)).min(1),
    offline: z.array(z.string().min(1)).min(1),
  }),
  /** Stacks derrubadas na manutenção completa, na ordem de parada (consumidores primeiro). */
  fullStop: z.array(stackId).min(1),
});

export const manifestSchema = z.object({
  version: z.literal(1),
  root: z.string().optional(),
  network: z.string().min(1).default("grample_net"),
  stacks: z.array(stack).min(1),
  sharedEnv: z.array(sharedEnv).default([]),
  tools: z.array(tool).default([]),
  maintenance: maintenance.optional(),
});

export type Stack = z.infer<typeof stack>;
export type Manifest = z.infer<typeof manifestSchema>;
export type Tool = z.infer<typeof tool>;
export type MaintenanceConfig = z.infer<typeof maintenance>;
export type Dependency = z.infer<typeof dependency>;

export const isDevOnly = (stack: Pick<Stack, "files">): boolean => stack.files.prod === undefined;

/** Arquivos do Compose de um modo. Stack só de dev tem um conjunto só, usado também para derrubá-la. */
export const composeFiles = (stack: Pick<Stack, "files">, mode: "dev" | "prod"): string[] => stack.files[mode] ?? stack.files.dev;

export interface ResolvedStack extends Stack {
  cwd: string;
}

export interface ResolvedManifest extends Omit<Manifest, "stacks"> {
  root: string;
  stacks: ResolvedStack[];
}
