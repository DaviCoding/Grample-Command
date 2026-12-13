import type { Finding } from "../types";
import type { PlanStep } from "../plan/planner";

export type EngineEvent =
  | { type: "job.started"; jobId: string; action: string; targets: string[] }
  | { type: "step.started"; jobId: string; step: PlanStep }
  | { type: "step.log"; jobId: string; stepId: string; line: string; stream: "stdout" | "stderr" }
  | { type: "step.finished"; jobId: string; stepId: string; status: "ok" | "failed" | "skipped"; error?: string }
  | { type: "job.finished"; jobId: string; status: "ok" | "failed" | "blocked" | "locked"; findings?: Finding[] };

export type Listener = (event: EngineEvent) => void;

export class EventBus {
  private listeners = new Set<Listener>();

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: EngineEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(event);
      } catch {
        this.listeners.delete(l);
      }
    }
  }
}
