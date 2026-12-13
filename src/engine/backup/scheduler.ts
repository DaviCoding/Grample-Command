import { zonedParts, zonedToUtc } from "./time";

export function dueNow(now: number, lastSuccessAt: number | null, time: string, tz: string): boolean {
  const p = zonedParts(now, tz);
  const [hh, mm] = time.split(":").map(Number);
  const scheduled = zonedToUtc(p.y, p.m, p.d, hh ?? 0, mm ?? 0, tz);
  return now >= scheduled && (lastSuccessAt === null || lastSuccessAt < scheduled);
}

export type TickResult = "idle" | "running" | "waiting" | "ran" | "failed";

export interface SchedulerDeps {
  time: string;
  timezone: string;
  retryMs: number;
  run: () => Promise<{ status: "ok" | "failed" | "busy" }>;
  lastSuccessAt: () => number | null;
  now?: () => number;
  intervalMs?: number;
}

export class BackupScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastAttemptAt: number | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async tick(): Promise<TickResult> {
    if (this.running) return "running";
    const now = this.now();
    if (!dueNow(now, this.deps.lastSuccessAt(), this.deps.time, this.deps.timezone)) return "idle";
    if (this.lastAttemptAt !== null && now - this.lastAttemptAt < this.deps.retryMs) return "waiting";
    this.running = true;
    this.lastAttemptAt = now;
    try {
      const res = await this.deps.run();
      return res.status === "ok" ? "ran" : "failed";
    } catch {
      return "failed";
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.deps.intervalMs ?? 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
