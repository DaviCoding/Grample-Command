import { COMPOSE_ENV, composeTarget, type DockerPort } from "../docker/docker";
import { descendantsOf, findWatchers, isOrphan, type ProcessTools } from "../host/processes";
import type { ResolvedManifest, ResolvedStack } from "../manifest/schema";
import type { Plan, PlanStep } from "../plan/planner";
import { containersReady } from "../state";
import type { JobStore } from "../store/store";
import { tail } from "../util";
import type { EventBus } from "./bus";
import type { LockManager } from "./locks";
import type { Supervisor } from "./supervisor";

export interface ExecContext {
  manifest: ResolvedManifest;
  docker: DockerPort;
  supervisor: Supervisor;
  processes: ProcessTools;
  store: JobStore;
  bus: EventBus;
  locks: LockManager;
  sleep(ms: number): Promise<void>;
  now(): number;
  pollMs: number;
  profileId: string;
  /** Backup usado pela manutenção completa; ausente quando não há backup configurado. */
  backup?: () => Promise<{ ok: boolean; error?: string }>;
}

export interface StepOutcome {
  id: string;
  status: "ok" | "failed" | "skipped";
  error?: string;
}

export interface ExecResult {
  jobId: string;
  status: "ok" | "failed" | "locked";
  steps: StepOutcome[];
}

interface StepResult {
  ok: boolean;
  error?: string;
}

export async function executePlan(plan: Plan, ctx: ExecContext, jobId: string, actor: string): Promise<ExecResult> {
  const { store, bus } = ctx;
  const base = { id: jobId, action: plan.action.kind, targets: plan.targets, mode: plan.action.mode, profile: ctx.profileId };

  const lock = ctx.locks.acquire(plan.targets, jobId);
  if (!lock.ok) {
    store.createJob({ ...base, startedAt: ctx.now(), status: "locked" });
    store.finishJob(jobId, "locked", ctx.now(), { busy: lock.busy });
    store.audit({ ts: ctx.now(), actor, event: "job.locked", detail: { jobId, busy: lock.busy } });
    bus.emit({ type: "job.finished", jobId, status: "locked" });
    return { jobId, status: "locked", steps: [] };
  }

  store.createJob({ ...base, startedAt: ctx.now() });
  plan.steps.forEach((s, i) => store.addStep({ jobId, id: s.id, idx: i, stack: s.stack, kind: s.kind, label: s.label }));
  store.audit({ ts: ctx.now(), actor, event: "job.started", detail: { jobId, action: plan.action, targets: plan.targets } });
  bus.emit({ type: "job.started", jobId, action: plan.action.kind, targets: plan.targets });

  const outcomes: StepOutcome[] = [];
  let failed = false;
  try {
    for (const step of plan.steps) {
      if (failed) {
        store.finishStep(jobId, step.id, "skipped", ctx.now());
        bus.emit({ type: "step.finished", jobId, stepId: step.id, status: "skipped" });
        outcomes.push({ id: step.id, status: "skipped" });
        continue;
      }
      store.startStep(jobId, step.id, ctx.now());
      bus.emit({ type: "step.started", jobId, step });
      const lines: string[] = [];
      const log = (line: string, stream: "stdout" | "stderr" = "stdout") => {
        lines.push(line);
        if (lines.length > 400) lines.shift();
        bus.emit({ type: "step.log", jobId, stepId: step.id, line, stream });
      };
      let result: StepResult;
      try {
        result = await runStep(step, ctx, log);
      } catch (e) {
        result = { ok: false, error: (e as Error).message };
      }
      if (result.ok) {
        store.finishStep(jobId, step.id, "ok", ctx.now(), { log: lines.join("\n") });
        bus.emit({ type: "step.finished", jobId, stepId: step.id, status: "ok" });
        outcomes.push({ id: step.id, status: "ok" });
      } else {
        failed = true;
        store.finishStep(jobId, step.id, "failed", ctx.now(), { error: result.error, log: lines.join("\n") });
        bus.emit({ type: "step.finished", jobId, stepId: step.id, status: "failed", error: result.error });
        outcomes.push({ id: step.id, status: "failed", error: result.error });
      }
    }
  } finally {
    ctx.locks.release(jobId);
  }

  const status = failed ? "failed" : "ok";
  store.finishJob(jobId, status, ctx.now());
  store.audit({ ts: ctx.now(), actor, event: "job.finished", detail: { jobId, status } });
  bus.emit({ type: "job.finished", jobId, status });
  return { jobId, status, steps: outcomes };
}

const LOCK_PATTERN = /exclusive lock|is still running/i;

function startWatch(ctx: ExecContext, stack: ResolvedStack, step: PlanStep, log: (line: string) => void): void {
  const target = composeTarget(stack, step.mode, step.profiles);
  ctx.supervisor.start(`${stack.id}:watch`, "docker", ctx.docker.composeArgs(target, ["watch"]), {
    cwd: target.cwd,
    env: COMPOSE_ENV,
    onLine: (line) => log(line),
  });
}

async function recoverWatch(
  ctx: ExecContext,
  stack: ResolvedStack,
  step: PlanStep,
  log: (line: string) => void,
): Promise<{ ok: boolean; error?: string }> {
  const key = `${stack.id}:watch`;
  if (!LOCK_PATTERN.test(ctx.supervisor.logs(key, 12).join("\n"))) return { ok: false };
  const procs = await ctx.processes.list();
  const mine = descendantsOf(procs, ctx.processes.selfPid);
  const holders = findWatchers(procs, stack.project).filter((h) => !mine.has(h.pid));
  const orphans = holders.filter((h) => isOrphan(h, (pid) => ctx.processes.alive(pid)));
  if (holders.length > 0 && orphans.length === holders.length) {
    log(`Encerrando watch anterior sem processo pai (PID ${orphans.map((o) => o.pid).join(", ")})`);
    for (const o of orphans) await ctx.processes.kill(o.pid);
    await ctx.sleep(1500);
    startWatch(ctx, stack, step, log);
    await ctx.sleep(1500);
    return { ok: ctx.supervisor.isRunning(key) };
  }
  if (holders.length > 0) {
    const pids = holders.map((h) => h.pid).join(", ");
    return {
      ok: false,
      error: `Já existe um 'docker compose watch' ativo para '${stack.id}' (PID ${pids}), provavelmente em outro terminal do Command. Encerre-o lá ou rode: pnpm cli down ${stack.id}`,
    };
  }
  // O Compose disse que um PID segura o lock, mas nenhum "compose ... watch" foi reconhecido.
  // Mantém o erro original, mas registra quem é o PID e como encerrá-lo.
  const reported = /PID\s+(\d+)/i.exec(ctx.supervisor.logs(key, 12).join("\n"))?.[1];
  if (reported) {
    const pid = Number(reported);
    const info = procs.find((p) => p.pid === pid);
    const who = info ? `${info.cmd.trim() || "(linha de comando indisponível)"} [PPID ${info.ppid}${mine.has(pid) ? ", filho deste Command" : ""}]` : "(não encontrado na lista de processos)";
    log(`O PID ${pid} segura o lock do projeto '${stack.project}': ${who}. Para encerrar (Windows): taskkill /PID ${pid} /T /F`);
  }
  return { ok: false };
}

async function runStep(step: PlanStep, ctx: ExecContext, log: (line: string, stream?: "stdout" | "stderr") => void): Promise<StepResult> {
  const stack = ctx.manifest.stacks.find((s) => s.id === step.stack)!;
  const base = composeTarget(stack, step.mode, step.profiles);
  const target = step.files ? { ...base, files: step.files } : base;
  const watchKey = `${step.stack}:watch`;

  switch (step.kind) {
    case "backup": {
      if (!ctx.backup) return { ok: false, error: "backup indisponível" };
      log("Executando backup antes da manutenção");
      const r = await ctx.backup();
      return r.ok ? { ok: true } : { ok: false, error: r.error ?? "backup falhou" };
    }
    case "compose-up":
    case "compose-down":
    case "compose-restart": {
      const res = await ctx.docker.compose(target, step.args, {
        timeoutMs: step.timeoutSec * 1000,
        onLine: (line, stream) => log(line, stream),
      });
      if (res.code === 0) return { ok: true };
      if (step.kind === "compose-up" && stack.oneShot.length > 0) {
        log(`--- logs de ${stack.oneShot.join(", ")} ---`);
        await ctx.docker.compose(target, ["logs", "--no-color", "--tail", "40", ...stack.oneShot], {
          timeoutMs: 30000,
          onLine: (line, stream) => log(line, stream),
        });
      }
      const reason = res.timedOut ? `tempo esgotado (${step.timeoutSec}s)` : tail(res.stderr || res.stdout, 12) || `código ${res.code}`;
      return { ok: false, error: reason };
    }

    case "compose-watch": {
      startWatch(ctx, stack, step, log);
      await ctx.sleep(1500);
      if (ctx.supervisor.isRunning(watchKey)) return { ok: true };
      const recovery = await recoverWatch(ctx, stack, step, log);
      if (recovery.ok) return { ok: true };
      return { ok: false, error: recovery.error ?? `watch encerrou (código ${ctx.supervisor.exitCode(watchKey)}): ${ctx.supervisor.logs(watchKey, 12).join("\n")}` };
    }

    case "stop-watch": {
      await ctx.supervisor.stop(watchKey);
      const procs = await ctx.processes.list();
      const mine = descendantsOf(procs, ctx.processes.selfPid);
      for (const h of findWatchers(procs, stack.project).filter((p) => !mine.has(p.pid))) {
        log(`Encerrando watch (PID ${h.pid})`);
        await ctx.processes.kill(h.pid);
      }
      return { ok: true };
    }

    case "wait-healthy": {
      const watching = step.mode === "dev" && stack.watch && !step.files;
      const deadline = ctx.now() + step.timeoutSec * 1000;
      let restarting = 0;
      let recovered = false;
      for (;;) {
        if (watching && !ctx.supervisor.isRunning(watchKey)) {
          if (!recovered) {
            recovered = true;
            const recovery = await recoverWatch(ctx, stack, step, log);
            if (recovery.ok) continue;
            if (recovery.error) return { ok: false, error: recovery.error };
          }
          return { ok: false, error: `o watch de '${step.stack}' encerrou: ${ctx.supervisor.logs(watchKey, 12).join("\n")}` };
        }
        const all = await ctx.docker.containers(step.containers);
        const list = step.containers.map((n) => all[n]!);
        if (!watching) {
          const missing = list.find((c) => !c.exists);
          if (missing) return { ok: false, error: `container '${missing.name}' não existe` };
          const dead = list.find((c) => c.status === "exited" || c.status === "dead");
          if (dead) return { ok: false, error: `container '${dead.name}' encerrou (código ${dead.exitCode})` };
          const sick = list.find((c) => c.health === "unhealthy");
          if (sick) return { ok: false, error: `container '${sick.name}' está unhealthy` };
        }
        restarting = list.some((c) => c.status === "restarting") ? restarting + 1 : 0;
        if (restarting >= 5) return { ok: false, error: "container reiniciando em loop" };
        if (containersReady(list)) return { ok: true };
        if (ctx.now() >= deadline) {
          const summary = list.map((c) => `${c.name}=${c.status}${c.health ? `/${c.health}` : ""}`).join(", ");
          const output = watching ? `\n${ctx.supervisor.logs(watchKey, 8).join("\n")}` : "";
          return { ok: false, error: `tempo esgotado aguardando saúde (${summary})${output}` };
        }
        await ctx.sleep(ctx.pollMs);
      }
    }
  }
}
