import type { ResolvedManifest, ResolvedStack } from "../manifest/schema";
import { WATCH_START_TIMEOUT_SEC, type Plan, type PlanStep } from "../plan/planner";
import type { ActionRequest, Mode } from "../types";

export type MaintenanceScope = "frontend" | "full";
/** "maintenance": página do frontend. "offline": página "sem conexão" usada na manutenção completa. */
export type MaintenanceVariant = "maintenance" | "offline";

export interface MaintenanceState {
  scope: MaintenanceScope;
  since: number;
  actor: string;
  /** Modo em que cada stack estava antes de entrar; a saída restaura esses modos. */
  modes: Record<string, Mode>;
  error: string | null;
}

export const variantFor = (scope: MaintenanceScope): MaintenanceVariant => (scope === "full" ? "offline" : "maintenance");

/** Stacks que ficam travadas (ações normais bloqueadas) enquanto a manutenção está ativa. */
export function lockedStacks(m: ResolvedManifest, scope: MaintenanceScope): string[] {
  const cfg = m.maintenance!;
  return scope === "full" ? [cfg.page, ...cfg.fullStop] : [cfg.page];
}

class Builder {
  readonly steps: PlanStep[] = [];

  constructor(private readonly m: ResolvedManifest) {}

  private stack(id: string): ResolvedStack {
    return this.m.stacks.find((s) => s.id === id)!;
  }

  private push(step: Omit<PlanStep, "id" | "profiles"> & { profiles?: string[] }): void {
    const index = String(this.steps.length + 1).padStart(2, "0");
    this.steps.push({ ...step, id: `${index}-${step.kind}-${step.stack}`, profiles: step.profiles ?? [] });
  }

  backup(stack: string, mode: Mode): void {
    this.push({ stack, kind: "backup", label: "Backup antes da manutenção", mode, args: [], containers: [], timeoutSec: 1800 });
  }

  /** Derruba a stack. Com `files`, derruba só a variante de manutenção (sem o compose base). */
  stop(id: string, mode: Mode, files?: string[]): void {
    const s = this.stack(id);
    if (!files && mode === "dev" && s.watch) {
      this.push({ stack: id, kind: "stop-watch", label: `Parar watch de ${id}`, mode, args: [], containers: [], timeoutSec: 15 });
    }
    this.push({
      stack: id,
      kind: "compose-down",
      label: files ? `Retirar a página de manutenção de ${id}` : `Derrubar ${id} (${mode})`,
      mode,
      args: ["down"],
      containers: [],
      timeoutSec: 180,
      profiles: s.optionalProfiles,
      files,
    });
  }

  /** Sobe a stack. Com `files`, sobe a variante de manutenção; sem, o modo normal (com watch em dev). */
  start(id: string, mode: Mode, files?: string[]): void {
    const s = this.stack(id);
    const watch = !files && mode === "dev" && s.watch;
    if (watch) {
      this.push({ stack: id, kind: "compose-watch", label: `Subir ${id} (dev, watch)`, mode, args: ["watch"], containers: [], timeoutSec: 600 });
    } else {
      this.push({
        stack: id,
        kind: "compose-up",
        label: files ? `Subir a página de manutenção de ${id}` : `Subir ${id} (${mode})`,
        mode,
        args: ["up", "-d"],
        containers: [],
        timeoutSec: 900,
        files,
      });
    }
    this.push({
      stack: id,
      kind: "wait-healthy",
      label: files ? `Aguardar a página de ${id}` : `Aguardar ${id} saudável`,
      mode,
      args: [],
      containers: s.containers,
      timeoutSec: watch ? Math.max(s.healthTimeoutSec, WATCH_START_TIMEOUT_SEC) : s.healthTimeoutSec,
      files,
    });
  }

  finish(kind: ActionRequest["kind"], scope: MaintenanceScope, defaultMode: Mode): Plan {
    const targets = lockedStacks(this.m, scope);
    return { action: { kind, stacks: targets, mode: defaultMode }, targets, steps: this.steps };
  }
}

/**
 * Entrar: (backup, se completa) → trocar a página do frontend → derrubar o restante.
 * A ordem da lista `fullStop` é a ordem de parada (consumidores primeiro: gl, backend, infra).
 */
export function buildEnterPlan(m: ResolvedManifest, scope: MaintenanceScope, modes: Record<string, Mode>, withBackup: boolean, defaultMode: Mode): Plan {
  const cfg = m.maintenance!;
  const b = new Builder(m);
  const mode = (id: string): Mode => modes[id] ?? defaultMode;
  if (withBackup) b.backup(m.stacks.find((s) => s.stateful)?.id ?? cfg.page, defaultMode);
  b.stop(cfg.page, mode(cfg.page));
  b.start(cfg.page, mode(cfg.page), cfg.files[variantFor(scope)]);
  if (scope === "full") for (const id of cfg.fullStop) b.stop(id, mode(id));
  return b.finish("maintenance-on", scope, defaultMode);
}

/**
 * Sair: sobe o restante na ordem inversa (infra, backend, gl), depois troca a página
 * de volta para o frontend normal, para que a página só saia quando o resto já estiver pronto.
 */
export function buildExitPlan(m: ResolvedManifest, scope: MaintenanceScope, modes: Record<string, Mode>, defaultMode: Mode): Plan {
  const cfg = m.maintenance!;
  const b = new Builder(m);
  const mode = (id: string): Mode => modes[id] ?? defaultMode;
  if (scope === "full") for (const id of [...cfg.fullStop].reverse()) b.start(id, mode(id));
  b.stop(cfg.page, mode(cfg.page), cfg.files[variantFor(scope)]);
  b.start(cfg.page, mode(cfg.page));
  return b.finish("maintenance-off", scope, defaultMode);
}
