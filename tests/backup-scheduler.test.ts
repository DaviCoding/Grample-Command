import { describe, expect, it } from "vitest";
import { BackupScheduler, dueNow } from "../src/engine/backup/scheduler";

const TZ = "America/Recife";
const at = (iso: string) => Date.parse(iso);

describe("agendamento", () => {
  it("só vence a partir do horário local configurado", () => {
    const yesterday = at("2026-12-03T06:05:00Z");
    expect(dueNow(at("2026-12-04T05:59:00Z"), yesterday, "03:00", TZ)).toBe(false);
    expect(dueNow(at("2026-12-04T06:00:00Z"), yesterday, "03:00", TZ)).toBe(true);
  });

  it("não repete depois de um sucesso no dia", () => {
    expect(dueNow(at("2026-12-04T15:00:00Z"), at("2026-12-04T06:05:00Z"), "03:00", TZ)).toBe(false);
  });

  it("recupera backup perdido quando o processo volta depois do horário", () => {
    expect(dueNow(at("2026-12-04T18:00:00Z"), at("2026-12-03T06:05:00Z"), "03:00", TZ)).toBe(true);
    expect(dueNow(at("2026-12-04T18:00:00Z"), null, "03:00", TZ)).toBe(true);
  });

  it("usa o dia local, não o dia UTC", () => {
    expect(dueNow(at("2026-12-04T02:00:00Z"), at("2026-12-03T06:05:00Z"), "03:00", TZ)).toBe(false);
    expect(dueNow(at("2026-12-04T02:00:00Z"), at("2026-12-02T06:05:00Z"), "03:00", TZ)).toBe(true);
  });

  it("tick executa uma vez, espera entre falhas e tenta de novo depois", async () => {
    let now = at("2026-12-04T06:00:00Z");
    let last: number | null = at("2026-12-03T06:05:00Z");
    let outcome: "ok" | "failed" = "failed";
    let runs = 0;
    const s = new BackupScheduler({
      time: "03:00",
      timezone: TZ,
      retryMs: 15 * 60_000,
      now: () => now,
      lastSuccessAt: () => last,
      run: async () => {
        runs += 1;
        if (outcome === "ok") last = now;
        return { status: outcome };
      },
    });
    expect(await s.tick()).toBe("failed");
    now += 60_000;
    expect(await s.tick()).toBe("waiting");
    now += 15 * 60_000;
    outcome = "ok";
    expect(await s.tick()).toBe("ran");
    expect(await s.tick()).toBe("idle");
    expect(runs).toBe(2);
  });

  it("não sobrepõe execuções e trata exceções como falha", async () => {
    const now = at("2026-12-04T06:00:00Z");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = new BackupScheduler({
      time: "03:00",
      timezone: TZ,
      retryMs: 1,
      now: () => now,
      lastSuccessAt: () => null,
      run: async () => {
        await gate;
        return { status: "ok" };
      },
    });
    const first = s.tick();
    expect(await s.tick()).toBe("running");
    release();
    expect(await first).toBe("ran");
    const boom = new BackupScheduler({ time: "03:00", timezone: TZ, retryMs: 1, now: () => now, lastSuccessAt: () => null, run: async () => { throw new Error("x"); } });
    expect(await boom.tick()).toBe("failed");
  });
});
