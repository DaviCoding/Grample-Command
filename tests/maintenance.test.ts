import { describe, expect, it } from "vitest";
import { parseManifest } from "../src/engine/manifest/load";
import type { PrepareOk } from "../src/engine/engine";
import { buildEnterPlan, buildExitPlan, lockedStacks } from "../src/engine/maintenance/plan";
import { EventBus } from "../src/engine/run/bus";
import { executePlan, type ExecContext } from "../src/engine/run/executor";
import { LockManager } from "../src/engine/run/locks";
import type { Mode } from "../src/engine/types";
import raw from "../grample.manifest.json";
import { makeEngine, manifest } from "./helpers";
import { watchingSupervisor } from "./fake-watch";

const MODES: Record<string, Mode> = { frontend: "dev", backend: "prod", gl: "prod", infra: "prod" };
const kinds = (steps: { kind: string; stack: string }[]) => steps.map((s) => `${s.kind}:${s.stack}`);

/** Engine com containers simulados: `up`/`watch` põem os containers do projeto no ar, `down` tira. */
function engineFor(role: "dev" | "server" = "dev") {
  let made!: ReturnType<typeof makeEngine>;
  const supervisor = watchingSupervisor((project) => {
    for (const s of made.manifest.stacks) if (s.project === project) for (const c of s.containers) made.docker.states.set(c, { status: "running", health: "healthy" });
  });
  made = makeEngine({ role, supervisor });
  const byProject = Object.fromEntries(made.manifest.stacks.map((s) => [s.project, s.containers]));
  made.docker.handler = (target, args) => {
    const containers = byProject[target.project] ?? [];
    if (args.includes("down")) for (const c of containers) made.docker.states.delete(c);
    if (args.includes("up")) for (const c of containers) made.docker.states.set(c, { status: "running", health: "healthy" });
  };
  for (const s of made.manifest.stacks) made.docker.up(...s.containers);
  const front = made.manifest.stacks.find((s) => s.id === "frontend")!;
  made.fs.set(`${front.cwd}/compose.maintenance.yml`, "");
  made.fs.set(`${front.cwd}/compose.offline.yml`, "");
  return made;
}

describe("manifesto: manutenção", () => {
  it("carrega a configuração real", () => {
    const m = parseManifest(raw, { root: "/apps" });
    expect(m.maintenance).toMatchObject({ page: "frontend", fullStop: ["gl", "backend", "infra"] });
  });

  it("rejeita página que é também parada completa, e stacks desconhecidas", () => {
    const bad = structuredClone(raw) as any;
    bad.maintenance.fullStop = ["frontend"];
    expect(() => parseManifest(bad, { root: "/apps" })).toThrow(/não pode incluir/);
    const bad2 = structuredClone(raw) as any;
    bad2.maintenance.page = "fantasma";
    expect(() => parseManifest(bad2, { root: "/apps" })).toThrow(/desconhecida/);
  });

  it("stacks travadas: só a página no escopo frontend, página + parada completa no escopo full", () => {
    const m = manifest();
    expect(lockedStacks(m, "frontend")).toEqual(["frontend"]);
    expect(lockedStacks(m, "full")).toEqual(["frontend", "gl", "backend", "infra"]);
  });
});

describe("planos de manutenção", () => {
  it("frontend: troca só a página (sem compose base, com watch parado antes)", () => {
    const plan = buildEnterPlan(manifest(), "frontend", MODES, false, "dev");
    expect(kinds(plan.steps)).toEqual(["stop-watch:frontend", "compose-down:frontend", "compose-up:frontend", "wait-healthy:frontend"]);
    expect(plan.steps[2]!.files).toEqual(["compose.maintenance.yml"]);
    expect(plan.targets).toEqual(["frontend"]);
  });

  it("completa: backup primeiro, página do frontend, depois gl, backend e infra (com profile admin)", () => {
    const plan = buildEnterPlan(manifest(), "full", MODES, true, "dev");
    expect(kinds(plan.steps)).toEqual([
      "backup:infra",
      "stop-watch:frontend",
      "compose-down:frontend",
      "compose-up:frontend",
      "wait-healthy:frontend",
      "compose-down:gl",
      "compose-down:backend",
      "compose-down:infra",
    ]);
    expect(plan.steps[3]!.files).toEqual(["compose.offline.yml"]);
    expect(plan.steps.at(-1)!.profiles).toEqual(["admin"]);
  });

  it("saída completa: infra, backend e gl antes da página voltar ao normal (watch em dev)", () => {
    const plan = buildExitPlan(manifest(), "full", MODES, "dev");
    expect(kinds(plan.steps)).toEqual([
      "compose-up:infra",
      "wait-healthy:infra",
      "compose-up:backend",
      "wait-healthy:backend",
      "compose-up:gl",
      "wait-healthy:gl",
      "compose-down:frontend",
      "compose-watch:frontend",
      "wait-healthy:frontend",
    ]);
    expect(plan.steps[6]!.files).toEqual(["compose.offline.yml"]);
    expect(plan.steps[7]!.files).toBeUndefined();
  });

  it("saída do frontend: derruba a página de manutenção e sobe o normal", () => {
    const plan = buildExitPlan(manifest(), "frontend", MODES, "dev");
    expect(kinds(plan.steps)).toEqual(["compose-down:frontend", "compose-watch:frontend", "wait-healthy:frontend"]);
    expect(plan.steps[0]!.files).toEqual(["compose.maintenance.yml"]);
  });

  it("falha no backup interrompe a manutenção antes de derrubar qualquer stack", async () => {
    const made = makeEngine({ role: "dev" });
    const plan = buildEnterPlan(made.manifest, "full", MODES, true, "dev");
    const ctx: ExecContext = {
      manifest: made.manifest,
      docker: made.docker,
      supervisor: made.engine.supervisor,
      processes: made.engine.processes,
      store: made.engine.store,
      bus: new EventBus(),
      locks: new LockManager(),
      sleep: async () => {},
      now: () => 0,
      pollMs: 1,
      profileId: "test",
      backup: async () => ({ ok: false, error: "R2 fora do ar" }),
    };
    const result = await executePlan(plan, ctx, "job-1", "test");
    expect(result.status).toBe("failed");
    expect(result.steps[0]).toMatchObject({ status: "failed", error: "R2 fora do ar" });
    expect(result.steps.slice(1).every((s) => s.status === "skipped")).toBe(true);
    expect(made.docker.calls).toHaveLength(0);
  });
});

describe("ciclo completo no Engine", () => {
  it("entra e sai da manutenção do frontend; ações nas stacks travadas são bloqueadas", async () => {
    const made = engineFor();
    const eng = made.engine;
    const prep = (await eng.prepareMaintenance("on", "frontend")) as PrepareOk;
    expect(prep.ok).toBe(true);
    expect((await eng.executeMaintenance(prep, "job-on", "test")).status).toBe("ok");
    expect(eng.maintenanceState()).toMatchObject({ scope: "frontend", error: null });
    expect(made.docker.calls.some((c) => c.args.includes("compose.maintenance.yml"))).toBe(true);

    const blocked = await eng.check({ kind: "up", stacks: ["frontend"], mode: "dev" });
    expect(blocked.blocked).toBe(true);
    expect(blocked.findings[0]!.guard).toBe("maintenance");
    expect((await eng.check({ kind: "status", stacks: "all", mode: "dev" })).blocked).toBe(false);

    expect((await eng.prepareMaintenance("on", "full")).ok).toBe(false);

    const exit = (await eng.prepareMaintenance("off")) as PrepareOk;
    expect((await eng.executeMaintenance(exit, "job-off", "test")).status).toBe("ok");
    expect(eng.maintenanceState()).toBeNull();
  });

  it("manutenção completa sem backup: o servidor recusa, o dev avisa e segue", async () => {
    const server = await engineFor("server").engine.prepareMaintenance("on", "full");
    expect(server).toMatchObject({ ok: false, code: "backup_required" });

    const made = engineFor("dev");
    const prep = (await made.engine.prepareMaintenance("on", "full")) as PrepareOk;
    expect(prep.warnings[0]).toMatch(/sem snapshot/);
    expect((await made.engine.executeMaintenance(prep, "job", "test")).status).toBe("ok");
    expect(made.docker.states.has("grample-node")).toBe(false);
    expect(made.docker.states.has("grample-frontend")).toBe(true);

    const exit = (await made.engine.prepareMaintenance("off")) as PrepareOk;
    expect((await made.engine.executeMaintenance(exit, "job2", "test")).status).toBe("ok");
    expect(made.docker.states.has("grample-node")).toBe(true);
    expect(made.docker.states.has("grample-postgres")).toBe(true);
  });

  it("não inicia sem o compose de manutenção e não entra duas vezes", async () => {
    const made = makeEngine({ role: "dev" });
    expect(await made.engine.prepareMaintenance("on", "frontend")).toMatchObject({ ok: false, code: "files" });

    const ok = engineFor();
    const prep = (await ok.engine.prepareMaintenance("on", "frontend")) as PrepareOk;
    await ok.engine.executeMaintenance(prep, "j1", "test");
    expect(await ok.engine.prepareMaintenance("on", "frontend")).toMatchObject({ ok: false, code: "active" });
    expect(await ok.engine.prepareMaintenance("off")).toMatchObject({ ok: true });
  });

  it("sair sem estar em manutenção é recusado", async () => {
    expect(await engineFor().engine.prepareMaintenance("off")).toMatchObject({ ok: false, code: "not_active" });
  });
});
