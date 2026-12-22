import { randomUUID } from "node:crypto";
import { BackupService } from "./backup/service";
import type { BackupConfig } from "./backup/config";
import type { ObjectStore } from "./backup/objects";
import { createDocker, type DockerInfo, type DockerPort } from "./docker/docker";
import { builtinGuards } from "./guards/builtin";
import { createFacts } from "./guards/facts";
import { runGuards } from "./guards/run";
import type { Guard } from "./guards/types";
import { realFs, type FsPort } from "./host/fs";
import type { Profile } from "./host/profile";
import { analyzeHealth, probePostgres, probeRedis, type HealthReport } from "./observe/health";
import { inspectDetails } from "./observe/inspect";
import { MetricsService } from "./observe/metrics";
import { RedisAdmin } from "./redis/redis";
import type { RedisConfig } from "./redis/config";
import { ToolsService } from "./tools/tools";
import { createProcessTools, type ProcessTools } from "./host/processes";
import { exec, execFiles, type Exec, type ExecFiles } from "./host/shell";
import { isDevOnly, type ResolvedManifest } from "./manifest/schema";
import { buildPlan, type Plan } from "./plan/planner";
import { EventBus } from "./run/bus";
import { executePlan, type ExecContext, type StepOutcome } from "./run/executor";
import { LockManager } from "./run/locks";
import { Supervisor } from "./run/supervisor";
import { JobStore } from "./store/store";
import type { ActionRequest, Finding, Mode, StackState } from "./types";
import { buildEnterPlan, buildExitPlan, lockedStacks, variantFor, type MaintenanceScope, type MaintenanceState } from "./maintenance/plan";
import path from "node:path";
import { sleep as realSleep } from "./util";

const MAINTENANCE_KEY = "maintenance";

export interface PrepareOk {
  ok: true;
  action: "on" | "off";
  scope: MaintenanceScope;
  plan: Plan;
  modes: Record<string, Mode>;
  warnings: string[];
}

export interface PrepareFail {
  ok: false;
  code: string;
  error: string;
}

export type PrepareResult = PrepareOk | PrepareFail;

export interface EngineBackupOptions {
  config: BackupConfig;
  objects: ObjectStore | null;
  key?: Buffer | null;
  exec?: Exec;
  execFiles?: ExecFiles;
}

export interface EngineOptions {
  manifest: ResolvedManifest;
  profile: Profile;
  docker?: DockerPort;
  fs?: FsPort;
  store?: JobStore;
  supervisor?: Supervisor;
  processes?: ProcessTools;
  bus?: EventBus;
  guards?: Guard[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  backup?: EngineBackupOptions;
  /** Execução de comandos para métricas, saúde e Redis (padrão: processo real). */
  exec?: Exec;
  redis?: RedisConfig;
}

export interface CheckResult {
  plan: Plan;
  findings: Finding[];
  blocked: boolean;
  states: Record<string, StackState>;
}

export interface EngineRunResult {
  jobId: string;
  status: "ok" | "failed" | "blocked" | "locked";
  plan: Plan;
  findings: Finding[];
  steps: StepOutcome[];
}

export class Engine {
  readonly manifest: ResolvedManifest;
  readonly profile: Profile;
  readonly docker: DockerPort;
  readonly fs: FsPort;
  readonly store: JobStore;
  readonly supervisor: Supervisor;
  readonly processes: ProcessTools;
  readonly bus: EventBus;
  readonly locks = new LockManager();
  readonly backup: BackupService | null;
  readonly backupConfig: BackupConfig | null;
  readonly redis: RedisAdmin | null;
  readonly metrics: MetricsService;
  readonly tools: ToolsService;
  private readonly execFn: Exec;
  private healthCache: { at: number; report: HealthReport } | null = null;
  private readonly guards: Guard[];
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly pollMs: number;

  constructor(options: EngineOptions) {
    this.profile = options.profile;
    this.manifest = this.profile.allowedModes.includes("dev")
      ? options.manifest
      : { ...options.manifest, stacks: options.manifest.stacks.filter((s) => !isDevOnly(s)) };
    this.docker = options.docker ?? createDocker();
    this.fs = options.fs ?? realFs;
    this.store = options.store ?? new JobStore();
    this.supervisor = options.supervisor ?? new Supervisor();
    this.processes = options.processes ?? createProcessTools();
    this.bus = options.bus ?? new EventBus();
    this.guards = options.guards ?? builtinGuards;
    this.sleepFn = options.sleep ?? realSleep;
    this.nowFn = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? 2000;
    this.backupConfig = options.backup
      ? { ...options.backup.config, prefix: options.backup.config.prefix ?? (this.profile.role === "server" ? "prod" : "dev") }
      : null;
    this.backup =
      options.backup && this.backupConfig && this.backupConfig.enabled && options.backup.objects
        ? new BackupService({
            config: this.backupConfig,
            objects: options.backup.objects,
            exec: options.backup.exec ?? exec,
            execFiles: options.backup.execFiles ?? execFiles,
            containers: (names) => this.docker.containers(names),
            history: this.store,
            locks: this.locks,
            key: options.backup.key ?? null,
            now: this.nowFn,
            sleep: this.sleepFn,
          })
        : null;

    this.execFn = options.exec ?? exec;
    const redisCfg = options.redis;
    this.redis =
      redisCfg && redisCfg.enabled
        ? new RedisAdmin({
            exec: this.execFn,
            container: redisCfg.container ?? this.backupConfig?.redisContainer ?? "grample-redis",
            db: redisCfg.db,
            protectedPrefixes: redisCfg.protectedPrefixes,
            maxDeleteKeys: redisCfg.maxDeleteKeys,
          })
        : null;
    const watched = [...this.manifest.stacks.flatMap((s) => s.containers)];
    this.metrics = new MetricsService({
      exec: this.execFn,
      names: () => [...watched, ...this.tools.knownContainers()],
      diskFree: () => this.fs.freeBytes(this.manifest.root),
      now: this.nowFn,
    });
    this.tools = new ToolsService({
      manifest: this.manifest,
      docker: this.docker,
      states: () => this.status(),
      store: this.store,
      locks: this.locks,
      role: this.profile.role,
      defaultMode: this.profile.allowedModes[0] ?? "prod",
      sleep: this.sleepFn,
      now: this.nowFn,
    });
  }

  async health(options: { fresh?: boolean } = {}): Promise<HealthReport> {
    const now = this.nowFn();
    if (!options.fresh && this.healthCache && now - this.healthCache.at < 10_000) return this.healthCache.report;
    const info = await this.docker.info();
    const stacks = info.cli && info.daemon ? Object.values(await this.status()) : [];
    const names = this.manifest.stacks.flatMap((s) => s.containers);
    const details = info.cli && info.daemon ? await inspectDetails(this.execFn, names) : {};
    const running = (n: string) => details[n]?.status === "running";
    await this.metrics.refresh();
    const pgName = this.backupConfig?.postgresContainer ?? "grample-postgres";
    const [redis, postgres] = await Promise.all([
      this.redis && running(this.redis.container) ? probeRedis(this.redis) : Promise.resolve(null),
      running(pgName) ? probePostgres(this.execFn, pgName).then((probe) => ({ container: pgName, probe })) : Promise.resolve(null),
    ]);
    const report = analyzeHealth({
      now,
      role: this.profile.role,
      docker: { cli: info.cli, daemon: info.daemon, error: info.error },
      stacks,
      oneShot: this.manifest.stacks.flatMap((s) => s.oneShot),
      details,
      metrics: this.metrics.latest(),
      diskFreeBytes: this.fs.freeBytes(this.manifest.root),
      redis,
      postgres,
      backup: this.backupConfig
        ? {
            enabled: this.backupConfig.enabled,
            configured: this.backup !== null,
            requireRecentHours: this.backupConfig.requireRecentHours,
            lastSuccessAt: this.store.lastSuccessfulBackup()?.finishedAt ?? null,
          }
        : null,
    });
    this.healthCache = { at: now, report };
    return report;
  }

  async status(): Promise<Record<string, StackState>> {
    return createFacts(this.manifest, this.docker, this.fs).states();
  }

  async check(request: ActionRequest): Promise<CheckResult> {
    const facts = createFacts(this.manifest, this.docker, this.fs);
    const states = await facts.states();
    const plan = buildPlan(this.manifest, request, states);
    const report = await runGuards(this.guards, {
      manifest: this.manifest,
      profile: this.profile,
      action: request,
      targets: plan.targets,
      docker: this.docker,
      fs: this.fs,
      facts,
      backup: {
        enabled: this.backupConfig?.enabled ?? false,
        configured: this.backup !== null,
        requireRecentMs: (this.backupConfig?.requireRecentHours ?? 0) * 3_600_000,
        lastSuccessAt: this.store.lastSuccessfulBackup()?.finishedAt ?? null,
        now: this.nowFn(),
      },
    });
    const held = this.maintenanceHold(plan.targets, request.kind);
    return { plan, findings: [...held, ...report.findings], blocked: report.blocked || held.length > 0, states };
  }

  async run(request: ActionRequest, options: { actor?: string; jobId?: string } = {}): Promise<EngineRunResult> {
    const actor = options.actor ?? "cli";
    const jobId = options.jobId ?? randomUUID();
    const checked = await this.check(request);
    if (checked.blocked) {
      this.store.createJob({
        id: jobId,
        action: request.kind,
        targets: checked.plan.targets,
        mode: request.mode,
        profile: this.profile.id,
        startedAt: this.nowFn(),
        status: "blocked",
      });
      this.store.finishJob(jobId, "blocked", this.nowFn(), { findings: checked.findings });
      this.store.audit({ ts: this.nowFn(), actor, event: "job.blocked", detail: { jobId, action: request, findings: checked.findings } });
      this.bus.emit({ type: "job.finished", jobId, status: "blocked", findings: checked.findings });
      return { jobId, status: "blocked", plan: checked.plan, findings: checked.findings, steps: [] };
    }
    const result = await executePlan(checked.plan, this.execContext(), jobId, actor);
    return { jobId, status: result.status, plan: checked.plan, findings: checked.findings, steps: result.steps };
  }

  maintenanceState(): MaintenanceState | null {
    return (this.store.getKv(MAINTENANCE_KEY) as MaintenanceState | null) ?? null;
  }

  private setMaintenance(state: MaintenanceState | null): void {
    if (state) this.store.setKv(MAINTENANCE_KEY, state);
    else this.store.deleteKv(MAINTENANCE_KEY);
  }

  /** Stacks travadas pela manutenção ativa não aceitam subir, derrubar ou trocar de modo. */
  private maintenanceHold(targets: string[], kind: string): Finding[] {
    const state = this.maintenanceState();
    if (!state || !this.manifest.maintenance || kind === "status") return [];
    const held = lockedStacks(this.manifest, state.scope).filter((id) => targets.includes(id));
    if (held.length === 0) return [];
    return [
      {
        guard: "maintenance",
        severity: "block",
        message: `Modo manutenção (${state.scope}) ativo: ${held.join(", ")} não pode ser alterado`,
        hint: "Use 'Sair da manutenção' antes de subir ou derrubar estas stacks.",
      },
    ];
  }

  /** Valida e monta o plano de entrar ou sair da manutenção. Não executa nada. */
  async prepareMaintenance(action: "on" | "off", scope?: MaintenanceScope): Promise<PrepareResult> {
    const cfg = this.manifest.maintenance;
    if (!cfg) return { ok: false, code: "not_configured", error: "Manutenção não configurada: defina 'maintenance' em grample.manifest.json" };
    const info = await this.docker.info();
    if (!info.cli || !info.daemon) return { ok: false, code: "docker", error: `Docker indisponível${info.error ? `: ${info.error}` : ""}` };
    const defaultMode: Mode = this.profile.allowedModes[0] ?? "prod";
    const current = this.maintenanceState();

    if (action === "off") {
      if (!current) return { ok: false, code: "not_active", error: "O sistema não está em manutenção" };
      return { ok: true, action, scope: current.scope, plan: buildExitPlan(this.manifest, current.scope, current.modes, defaultMode), modes: current.modes, warnings: [] };
    }

    if (current) return { ok: false, code: "active", error: `Já está em manutenção (${current.scope}). Saia antes de iniciar outra.` };
    if (!scope) return { ok: false, code: "invalid", error: "Escolha o escopo: frontend ou completa" };
    const page = this.manifest.stacks.find((s) => s.id === cfg.page)!;
    for (const file of cfg.files[variantFor(scope)]) {
      if (!this.fs.exists(path.join(page.cwd, file))) return { ok: false, code: "files", error: `Arquivo de manutenção ausente: ${page.dir}/${file}` };
    }
    const warnings: string[] = [];
    let withBackup = false;
    if (scope === "full") {
      if (this.backup) withBackup = true;
      else if (this.profile.role === "server") {
        return { ok: false, code: "backup_required", error: "A manutenção completa no servidor exige backup configurado (veja docs/BACKUP.md)." };
      } else warnings.push("Sem backup configurado: a manutenção completa segue sem snapshot.");
    }
    const states = await this.status();
    const modes: Record<string, Mode> = Object.fromEntries(lockedStacks(this.manifest, scope).map((id) => [id, states[id]?.mode ?? defaultMode]));
    return { ok: true, action, scope, plan: buildEnterPlan(this.manifest, scope, modes, withBackup, defaultMode), modes, warnings };
  }

  /**
   * Executa um plano preparado. O estado é gravado de forma síncrona antes da primeira espera,
   * então duas requisições simultâneas não conseguem entrar em manutenção ao mesmo tempo.
   */
  async executeMaintenance(prep: PrepareOk, jobId: string, actor: string): Promise<{ jobId: string; status: "ok" | "failed"; error?: string }> {
    if (prep.action === "on") {
      if (this.maintenanceState()) return { jobId, status: "failed", error: "Já está em manutenção" };
      this.setMaintenance({ scope: prep.scope, since: this.nowFn(), actor, modes: prep.modes, error: null });
    }
    const result = await executePlan(prep.plan, this.execContext(), jobId, actor);
    if (result.status === "locked") {
      if (prep.action === "on") this.setMaintenance(null);
      return { jobId, status: "failed", error: "Há outra operação em andamento nas stacks afetadas" };
    }
    const failed = result.steps.find((st) => st.status === "failed");
    const error = result.status === "ok" ? null : (failed?.error ?? "falha desconhecida");
    const current = this.maintenanceState();
    if (result.status === "ok" && prep.action === "off") this.setMaintenance(null);
    else if (current) this.setMaintenance({ ...current, error });
    this.store.audit({ ts: this.nowFn(), actor, event: `maintenance.${prep.action}`, detail: { jobId, scope: prep.scope, status: result.status, error } });
    return { jobId, status: result.status === "ok" ? "ok" : "failed", error: error ?? undefined };
  }

  private execContext(): ExecContext {
    const service = this.backup;
    return {
      manifest: this.manifest,
      docker: this.docker,
      supervisor: this.supervisor,
      processes: this.processes,
      store: this.store,
      bus: this.bus,
      locks: this.locks,
      sleep: this.sleepFn,
      now: this.nowFn,
      pollMs: this.pollMs,
      profileId: this.profile.id,
      backup: service
        ? async () => {
            const r = await service.run({ reason: "manutenção" });
            return r.status === "ok" ? { ok: true } : { ok: false, error: r.error ?? `backup ${r.status}` };
          }
        : undefined,
    };
  }

  async doctor(): Promise<{ profile: Profile; docker: DockerInfo; states: Record<string, StackState>; findings: Finding[] }> {
    const mode = this.profile.allowedModes[0] ?? "prod";
    const info = await this.docker.info();
    if (!info.cli || !info.daemon) {
      const checked = await this.check({ kind: "status", stacks: "all", mode }).catch(() => null);
      return { profile: this.profile, docker: info, states: {}, findings: checked?.findings ?? [] };
    }
    const checked = await this.check({ kind: "up", stacks: "all", mode });
    return { profile: this.profile, docker: info, states: checked.states, findings: checked.findings };
  }
}
