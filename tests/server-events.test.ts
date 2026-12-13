import { describe, expect, it } from "vitest";
import { EventBus, type EngineEvent } from "../src/engine/run/bus";
import { EventLog, sseResponse } from "../src/server/events";

const started = (jobId: string): EngineEvent => ({ type: "job.started", jobId, action: "up", targets: ["infra"] });
const log = (jobId: string, line: string): EngineEvent => ({ type: "step.log", jobId, stepId: "01", line, stream: "stdout" });

async function readChunks(response: Response, until: (text: string) => boolean, timeoutMs = 1000): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !until(text)) {
    const next = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 50))]);
    if (next && !next.done) text += decoder.decode(next.value);
    if (next && next.done) break;
  }
  await reader.cancel().catch(() => undefined);
  return text;
}

describe("EventLog", () => {
  it("numera os eventos, filtra por job e limita o buffer", () => {
    const bus = new EventBus();
    const l = new EventLog(bus, 3, () => 42);
    for (const e of [started("a"), log("a", "1"), log("b", "2"), log("a", "3")]) bus.emit(e);
    expect(l.since(0).map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(l.since(2).map((e) => e.seq)).toEqual([3, 4]);
    expect(l.since(0, "a").map((e) => e.seq)).toEqual([2, 4]);
    expect(l.since(0)[0]!.at).toBe(42);
  });

  it("notifica assinantes e para depois do cancelamento e do dispose", () => {
    const bus = new EventBus();
    const l = new EventLog(bus);
    const seen: number[] = [];
    const off = l.subscribe((e) => seen.push(e.seq));
    bus.emit(started("a"));
    off();
    bus.emit(started("b"));
    expect(seen).toEqual([1]);
    l.dispose();
    bus.emit(started("c"));
    expect(l.since(0)).toHaveLength(2);
  });
});

describe("SSE", () => {
  it("envia cabeçalhos, repete o histórico e transmite eventos novos", async () => {
    const bus = new EventBus();
    const l = new EventLog(bus);
    bus.emit(started("a"));
    bus.emit(log("a", "antigo"));
    const ac = new AbortController();
    const response = sseResponse(l, { lastEventId: 1, signal: ac.signal });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    setTimeout(() => bus.emit(log("a", "novo")), 20);
    const text = await readChunks(response, (t) => t.includes("novo"));
    expect(text).toContain("retry: 3000");
    expect(text).not.toContain("job.started");
    expect(text).toContain("id: 2\nevent: engine");
    expect(text).toContain('"line":"antigo"');
    expect(text).toContain('"line":"novo"');
    ac.abort();
  });

  it("filtra por job", async () => {
    const bus = new EventBus();
    const l = new EventLog(bus);
    const ac = new AbortController();
    const response = sseResponse(l, { lastEventId: 0, jobId: "b", signal: ac.signal });
    setTimeout(() => {
      bus.emit(log("a", "do-a"));
      bus.emit(log("b", "do-b"));
    }, 20);
    const text = await readChunks(response, (t) => t.includes("do-b"));
    expect(text).toContain("do-b");
    expect(text).not.toContain("do-a");
    ac.abort();
  });

  it("envia batimentos e libera o assinante quando a conexão fecha", async () => {
    const bus = new EventBus();
    const l = new EventLog(bus);
    const ac = new AbortController();
    const response = sseResponse(l, { lastEventId: 0, signal: ac.signal, heartbeatMs: 20 });
    const text = await readChunks(response, (t) => t.includes(": ping"));
    expect(text).toContain(": ping");
    ac.abort();
    let delivered = 0;
    const probe = l.subscribe(() => delivered++);
    bus.emit(started("x"));
    expect(delivered).toBe(1);
    probe();
  });
});
