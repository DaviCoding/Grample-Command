import type { EngineEvent, EventBus } from "../engine/run/bus";

export interface LoggedEvent {
  seq: number;
  at: number;
  event: EngineEvent;
}

type Listener = (entry: LoggedEvent) => void;

export class EventLog {
  private readonly buffer: LoggedEvent[] = [];
  private readonly listeners = new Set<Listener>();
  private seq = 0;
  private readonly detach: () => void;

  constructor(
    bus: EventBus,
    private readonly size = 1000,
    private readonly now: () => number = Date.now,
  ) {
    this.detach = bus.on((event) => this.push(event));
  }

  private push(event: EngineEvent): void {
    const entry: LoggedEvent = { seq: ++this.seq, at: this.now(), event };
    this.buffer.push(entry);
    if (this.buffer.length > this.size) this.buffer.shift();
    for (const l of [...this.listeners]) l(entry);
  }

  since(seq: number, jobId?: string): LoggedEvent[] {
    return this.buffer.filter((e) => e.seq > seq && (!jobId || e.event.jobId === jobId));
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.detach();
    this.listeners.clear();
  }
}

export interface SseOptions {
  lastEventId: number;
  jobId?: string;
  signal: AbortSignal;
  heartbeatMs?: number;
}

export function sseResponse(log: EventLog, options: SseOptions): Response {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (text: string) => {
        if (!closed) controller.enqueue(encoder.encode(text));
      };
      const frame = (e: LoggedEvent) => `id: ${e.seq}\nevent: engine\ndata: ${JSON.stringify({ at: e.at, ...e.event })}\n\n`;
      send("retry: 3000\n\n");
      for (const e of log.since(options.lastEventId, options.jobId)) send(frame(e));
      const unsubscribe = log.subscribe((e) => {
        if (!options.jobId || e.event.jobId === options.jobId) send(frame(e));
      });
      const timer = setInterval(() => send(": ping\n\n"), options.heartbeatMs ?? 15000);
      timer.unref?.();
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        unsubscribe();
        try {
          controller.close();
        } catch {
          return;
        }
      };
      if (options.signal.aborted) cleanup();
      else options.signal.addEventListener("abort", cleanup, { once: true });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
