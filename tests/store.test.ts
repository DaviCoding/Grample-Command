import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { JobStore } from "../src/engine/store/store";

const dir = mkdtempSync(path.join(tmpdir(), "gcmd-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("store", () => {
  it("grava job, passos e auditoria", () => {
    const s = new JobStore();
    s.createJob({ id: "j1", action: "up", targets: ["infra"], mode: "prod", profile: "linux-server", startedAt: 1 });
    s.addStep({ jobId: "j1", id: "01-a", idx: 0, stack: "infra", kind: "compose-up", label: "Subir" });
    s.addStep({ jobId: "j1", id: "02-b", idx: 1, stack: "infra", kind: "wait-healthy", label: "Aguardar" });
    s.startStep("j1", "01-a", 2);
    s.finishStep("j1", "01-a", "ok", 3, { log: "linha" });
    s.finishStep("j1", "02-b", "failed", 4, { error: "timeout" });
    s.finishJob("j1", "failed", 5, { motivo: "x" });
    s.audit({ ts: 6, actor: "cli", event: "job.finished", detail: { jobId: "j1" } });
    const job = s.getJob("j1")!;
    expect(job).toMatchObject({ status: "failed", targets: ["infra"], startedAt: 1, finishedAt: 5, profile: "linux-server" });
    expect(job.steps.map((x) => [x.id, x.status, x.error])).toEqual([["01-a", "ok", null], ["02-b", "failed", "timeout"]]);
    expect(job.steps[0]).toMatchObject({ startedAt: 2, finishedAt: 3, log: "linha" });
    expect(JSON.parse(job.summary!)).toEqual({ motivo: "x" });
    expect(s.listAudit()[0]).toMatchObject({ actor: "cli", event: "job.finished" });
  });

  it("lista jobs do mais recente para o mais antigo e limita o log", () => {
    const s = new JobStore();
    for (const [id, t] of [["a", 1], ["b", 2], ["c", 3]] as const) s.createJob({ id, action: "up", targets: [], mode: "dev", profile: "p", startedAt: t });
    expect(s.listJobs(2).map((j) => j.id)).toEqual(["c", "b"]);
    s.addStep({ jobId: "a", id: "s", idx: 0, stack: "x", kind: "k", label: "l" });
    s.finishStep("a", "s", "ok", 9, { log: "x".repeat(50000) });
    expect(s.getJob("a")!.steps[0]!.log).toHaveLength(20000);
    expect(s.getJob("nao-existe")).toBeNull();
  });

  it("marca como interrompidos os jobs que ficaram rodando ao reabrir o arquivo", () => {
    const file = path.join(dir, "nested", "command.db");
    const first = new JobStore(file);
    first.createJob({ id: "run", action: "deploy", targets: ["backend"], mode: "prod", profile: "p", startedAt: 1 });
    first.addStep({ jobId: "run", id: "01", idx: 0, stack: "backend", kind: "compose-up", label: "l" });
    first.startStep("run", "01", 2);
    first.createJob({ id: "done", action: "up", targets: [], mode: "prod", profile: "p", startedAt: 3 });
    first.finishJob("done", "ok", 4);
    first.close();
    const second = new JobStore(file);
    expect(second.getJob("run")).toMatchObject({ status: "interrupted" });
    expect(second.getJob("run")!.steps[0]!.status).toBe("interrupted");
    expect(second.getJob("done")!.status).toBe("ok");
    second.close();
  });
});
