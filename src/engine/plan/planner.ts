import { fullOrder, transitive } from "../graph";
import { isDevOnly, type ResolvedManifest } from "../manifest/schema";
import type { ActionRequest, Mode, StackState } from "../types";

export type StepKind = "compose-up" | "compose-watch" | "compose-down" | "compose-restart" | "wait-healthy" | "stop-watch" | "backup";

export interface PlanStep {
  id: string;
  stack: string;
  kind: StepKind;
  label: string;
  mode: Mode;
  args: string[];
  containers: string[];
  timeoutSec: number;
  profiles: string[];
  /** Arquivos compose alternativos (manutenção). Ausente = arquivos do modo. */
  files?: string[];
}

export interface Plan {
  action: ActionRequest;
  targets: string[];
  steps: PlanStep[];
}

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanError";
  }
}

export function resolveTargets(manifest: ResolvedManifest, request: ActionRequest): string[] {
  const known = manifest.stacks.map((s) => s.id);
  // Em prod, "tudo" ignora as stacks só de dev. Derrubar e trocar de modo ainda as alcançam, para pará-las.
  const starts = request.kind === "up" || request.kind === "deploy" || request.kind === "restart";
  const devOnly = request.mode === "prod" ? manifest.stacks.filter(isDevOnly).map((s) => s.id) : [];
  const requested = request.stacks === "all" ? known.filter((id) => !starts || !devOnly.includes(id)) : request.stacks;
  if (requested.length === 0) throw new PlanError("Nenhuma stack informada");
  for (const id of requested) if (!known.includes(id)) throw new PlanError(`Stack desconhecida: ${id}`);
  if (request.stacks !== "all" && (starts || request.kind === "switch-mode")) {
    for (const id of requested) if (devOnly.includes(id)) throw new PlanError(`A stack '${id}' só existe em modo dev`);
  }
  const wanted = new Set(requested);
  if (request.kind === "down") {
    if (request.withDependents) {
      for (const id of requested) for (const d of transitive(manifest.stacks, id, "dependents", ["hard"])) wanted.add(d);
    }
  } else if (request.withDeps) {
    for (const id of requested) for (const d of transitive(manifest.stacks, id, "dependencies", ["hard"])) wanted.add(d);
  }
  const ordered = fullOrder(manifest.stacks).filter((id) => wanted.has(id));
  return request.kind === "down" ? ordered.reverse() : ordered;
}

const MODE_LABEL: Record<Mode, string> = { dev: "dev", prod: "prod" };

export const WATCH_START_TIMEOUT_SEC = 600;

export function isAbsent(state: StackState | undefined): boolean {
  return state !== undefined && state.status === "down" && Object.values(state.containers).every((c) => !c.exists);
}

export function buildPlan(
  manifest: ResolvedManifest,
  request: ActionRequest,
  states: Record<string, StackState> = {},
): Plan {
  const stackOf = (id: string) => manifest.stacks.find((s) => s.id === id)!;
  const stopOnly = (id: string) => request.kind === "switch-mode" && request.mode === "prod" && isDevOnly(stackOf(id));
  const targets = (request.kind === "status" ? [] : resolveTargets(manifest, request)).filter((id) => !stopOnly(id) || (states[id] !== undefined && states[id].status !== "down"));
  const steps: PlanStep[] = [];
  const profilesFor = (id: string) => (request.profiles ?? []).filter((p) => stackOf(id).optionalProfiles.includes(p));
  const push = (step: Omit<PlanStep, "id" | "profiles"> & { profiles?: string[] }) => {
    const index = String(steps.length + 1).padStart(2, "0");
    steps.push({ ...step, id: `${index}-${step.kind}-${step.stack}`, profiles: step.profiles ?? profilesFor(step.stack) });
  };

  const stopSteps = (id: string, mode: Mode) => {
    const s = stackOf(id);
    if (mode === "dev" && s.watch) {
      push({ stack: id, kind: "stop-watch", label: `Parar watch de ${id}`, mode, args: [], containers: [], timeoutSec: 15 });
    }
    push({
      stack: id,
      kind: "compose-down",
      label: `Derrubar ${id} (${MODE_LABEL[mode]})`,
      mode,
      args: ["down", ...(request.removeVolumes ? ["--volumes"] : [])],
      containers: [],
      timeoutSec: 180,
      // Sem os profiles, o Compose ignora (e deixa de pé) serviços como o pgAdmin.
      profiles: s.optionalProfiles,
    });
  };

  const startSteps = (id: string) => {
    const s = stackOf(id);
    const mode = request.mode;
    if (mode === "dev" && s.watch) {
      push({ stack: id, kind: "compose-watch", label: `Subir ${id} (dev, watch)`, mode, args: ["watch"], containers: [], timeoutSec: 600 });
    } else {
      push({
        stack: id,
        kind: "compose-up",
        label: `Subir ${id} (${MODE_LABEL[mode]})`,
        mode,
        args: ["up", "-d", ...(request.kind === "deploy" ? ["--build"] : [])],
        containers: [],
        timeoutSec: 900,
      });
    }
    push({
      stack: id,
      kind: "wait-healthy",
      label: `Aguardar ${id} saudável`,
      mode,
      args: [],
      containers: s.containers,
      timeoutSec: mode === "dev" && s.watch ? Math.max(s.healthTimeoutSec, WATCH_START_TIMEOUT_SEC) : s.healthTimeoutSec,
    });
  };

  switch (request.kind) {
    case "up":
    case "deploy":
      for (const id of targets) startSteps(id);
      break;
    case "restart":
      for (const id of targets) {
        push({ stack: id, kind: "compose-restart", label: `Reiniciar ${id}`, mode: request.mode, args: ["restart"], containers: [], timeoutSec: 180 });
        push({ stack: id, kind: "wait-healthy", label: `Aguardar ${id} saudável`, mode: request.mode, args: [], containers: stackOf(id).containers, timeoutSec: stackOf(id).healthTimeoutSec });
      }
      break;
    case "down":
      for (const id of targets) {
        if (isAbsent(states[id])) continue;
        stopSteps(id, isDevOnly(stackOf(id)) ? "dev" : (states[id]?.mode ?? request.mode));
      }
      break;
    case "switch-mode": {
      for (const id of [...targets].reverse()) {
        const st = states[id];
        if (st && st.status === "down") continue;
        const current: Mode = isDevOnly(stackOf(id)) ? "dev" : st?.mode ?? (request.mode === "dev" ? "prod" : "dev");
        if (current !== request.mode) stopSteps(id, current);
      }
      for (const id of targets) if (!stopOnly(id)) startSteps(id);
      break;
    }
    case "status":
      break;
  }
  return { action: request, targets, steps };
}
