import { randomUUID } from "node:crypto";
import { BackupScheduler } from "../engine/backup/scheduler";
import type { BackupRunResult } from "../engine/backup/service";
import { createEngine } from "../engine/bootstrap";
import type { CommandConfig } from "../engine/config";
import { createDocker, type DockerPort } from "../engine/docker/docker";
import type { Engine, PrepareOk } from "../engine/engine";
import type { ActionRequest } from "../engine/types";
import { AuthStore, RateLimiter } from "./auth";
import { EventLog } from "./events";
import { resolveHome, type Home } from "./home";

export interface CommandRuntime {
  home: Home;
  docker: DockerPort;
  auth: AuthStore;
  limiter: RateLimiter;
  startedAt: number;
  engine: Engine | null;
  config: CommandConfig | null;
  configError: string | null;
  events: EventLog | null;
  scheduler: BackupScheduler | null;
  backup: { running: boolean; last: BackupRunResult | null };
  pendingJobs: Set<string>;
  reload(): Promise<void>;
  dispose(): Promise<void>;
  startJob(request: ActionRequest, actor: string): string;
  startMaintenance(prep: PrepareOk, actor: string): string;
  runBackup(reason: string): Promise<BackupRunResult | null>;
}

export interface RuntimeOptions {
  env?: Record<string, string | undefined>;
  docker?: DockerPort;
  engineFactory?: (home: Home) => Promise<{ engine: Engine; config: CommandConfig }>;
}

export async function createRuntime(options: RuntimeOptions = {}): Promise<CommandRuntime> {
  const env = options.env ?? process.env;
  const home = resolveHome(env);
  const factory = options.engineFactory ?? ((h: Home) => createEngine({ cwd: h.root }));

  const rt: CommandRuntime = {
    home,
    docker: options.docker ?? createDocker(),
    auth: new AuthStore(home, env),
    limiter: new RateLimiter(5, 15 * 60 * 1000),
    startedAt: Date.now(),
    engine: null,
    config: null,
    configError: null,
    events: null,
    scheduler: null,
    backup: { running: false, last: null },
    pendingJobs: new Set<string>(),

    async reload() {
      await rt.dispose();
      await load();
    },

    async dispose() {
      rt.scheduler?.stop();
      rt.scheduler = null;
      await rt.engine?.supervisor.stopAll();
      rt.events?.dispose();
      rt.events = null;
      rt.engine = null;
      rt.config = null;
    },

    startJob(request, actor) {
      const engine = rt.engine;
      if (!engine) throw new Error("O Command ainda não está configurado");
      const jobId = randomUUID();
      rt.pendingJobs.add(jobId);
      void engine
        .run(request, { actor, jobId })
        .catch((e: unknown) => {
          console.error(`[command] job ${jobId} falhou: ${(e as Error).message}`);
        })
        .finally(() => rt.pendingJobs.delete(jobId));
      return jobId;
    },

    startMaintenance(prep, actor) {
      const engine = rt.engine;
      if (!engine) throw new Error("O Command ainda não está configurado");
      const jobId = randomUUID();
      rt.pendingJobs.add(jobId);
      void engine
        .executeMaintenance(prep, jobId, actor)
        .catch((e: unknown) => {
          console.error(`[command] manutenção ${jobId} falhou: ${(e as Error).message}`);
        })
        .finally(() => rt.pendingJobs.delete(jobId));
      return jobId;
    },

    async runBackup(reason) {
      const service = rt.engine?.backup;
      if (!service || rt.backup.running) return null;
      rt.backup.running = true;
      let result: BackupRunResult;
      try {
        result = await service.run({ reason });
      } finally {
        rt.backup.running = false;
      }
      rt.backup.last = result;
      return result;
    },
  };

  async function load(): Promise<void> {
    rt.configError = null;
    try {
      const { engine, config } = await factory(home);
      rt.engine = engine;
      rt.config = config;
      rt.events = new EventLog(engine.bus);
      if (engine.backup && config.backup.enabled && (engine.profile.role === "server" || config.backup.scheduleOnDev)) {
        rt.scheduler = new BackupScheduler({
          time: config.backup.time,
          timezone: config.backup.timezone,
          retryMs: config.backup.retryMinutes * 60_000,
          lastSuccessAt: () => engine.store.lastSuccessfulBackup()?.finishedAt ?? null,
          run: async () => (await rt.runBackup("agendado")) ?? { status: "busy" as const },
        });
        rt.scheduler.start();
      }
    } catch (e) {
      rt.configError = (e as Error).message;
    }
  }

  await load();
  return rt;
}

declare global {
  var __grampleRuntime: Promise<CommandRuntime> | undefined;
  var __grampleSignals: boolean | undefined;
}

export function getRuntime(): Promise<CommandRuntime> {
  globalThis.__grampleRuntime ??= createRuntime();
  if (!globalThis.__grampleSignals) {
    globalThis.__grampleSignals = true;
    const stop = () => {
      void globalThis.__grampleRuntime?.then((r) => r.dispose());
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
  return globalThis.__grampleRuntime;
}

export function setRuntime(rt: Promise<CommandRuntime> | CommandRuntime | null): void {
  globalThis.__grampleRuntime = rt === null ? undefined : Promise.resolve(rt);
}

export async function startCommand(): Promise<void> {
  const rt = await getRuntime();
  const token = rt.auth.ensureSetupToken();
  if (token) {
    console.log(`[command] Configuração inicial pendente. Token de setup: ${token}`);
    console.log(`[command] O token também está em ${rt.home.setupTokenFile}`);
  }
  if (rt.configError) console.log(`[command] Aguardando configuração: ${rt.configError.split("\n").slice(0, 2).join(" ")}`);
}
