import { describe, expect, it } from "vitest";
import { buildPlan, PlanError, resolveTargets } from "../src/engine/plan/planner";
import type { ActionRequest, StackState } from "../src/engine/types";
import { manifest } from "./helpers";

const m = manifest();
const req = (over: Partial<ActionRequest> = {}): ActionRequest => ({ kind: "up", stacks: "all", mode: "prod", ...over });
const state = (id: string, mode: "dev" | "prod" | null, status: StackState["status"] = "up"): StackState => ({ id, status, healthy: status === "up", mode, containers: {} });

describe("planner", () => {
  it("up all prod: ordem topológica e espera de saúde por stack", () => {
    const plan = buildPlan(m, req());
    expect(plan.targets[0]).toBe("infra");
    const kinds = plan.steps.map((s) => `${s.kind}:${s.stack}`);
    expect(kinds.indexOf("compose-up:infra")).toBeLessThan(kinds.indexOf("wait-healthy:infra"));
    expect(kinds.indexOf("wait-healthy:infra")).toBeLessThan(kinds.indexOf("compose-up:backend"));
    expect(plan.steps.filter((s) => s.kind === "wait-healthy")).toHaveLength(6);
    expect(plan.steps.find((s) => s.id.endsWith("compose-up-infra") || s.kind === "compose-up")?.args).toEqual(["up", "-d"]);
  });

  it("deploy acrescenta --build", () => {
    const plan = buildPlan(m, req({ kind: "deploy", stacks: ["backend"] }));
    expect(plan.steps[0]!.args).toEqual(["up", "-d", "--build"]);
  });

  it("dev usa watch só nas stacks com watch", () => {
    const plan = buildPlan(m, req({ mode: "dev", stacks: ["infra", "backend"] }));
    expect(plan.steps.find((s) => s.stack === "infra" && s.kind !== "wait-healthy")?.kind).toBe("compose-up");
    expect(plan.steps.find((s) => s.stack === "backend" && s.kind !== "wait-healthy")?.kind).toBe("compose-watch");
  });

  it("down inverte a ordem e usa o modo detectado", () => {
    const plan = buildPlan(m, req({ kind: "down" }), { backend: state("backend", "dev") });
    expect(plan.targets[plan.targets.length - 1]).toBe("infra");
    const backendDown = plan.steps.filter((s) => s.stack === "backend");
    expect(backendDown.map((s) => s.kind)).toEqual(["stop-watch", "compose-down"]);
    expect(backendDown[1]!.mode).toBe("dev");
    expect(plan.steps.find((s) => s.stack === "infra")?.mode).toBe("prod");
  });

  it("down pula stacks que já estão ausentes", () => {
    const gone: StackState = { id: "backend", status: "down", healthy: false, mode: null, containers: { "grample-node": { name: "grample-node", exists: false, status: "missing", health: null, exitCode: null, configFiles: [], image: null } } };
    const plan = buildPlan(m, req({ kind: "down", stacks: ["backend", "frontend"] }), { backend: gone });
    expect(plan.steps.map((s) => s.stack)).toEqual(["frontend"]);
  });

  it("down com removeVolumes acrescenta --volumes", () => {
    const plan = buildPlan(m, req({ kind: "down", stacks: ["frontend"], removeVolumes: true }));
    expect(plan.steps.find((s) => s.kind === "compose-down")?.args).toEqual(["down", "--volumes"]);
  });

  it("withDeps inclui dependências duras, withDependents inclui dependentes duros", () => {
    expect(resolveTargets(m, req({ stacks: ["backend"], withDeps: true }))).toEqual(["infra", "backend"]);
    expect(resolveTargets(m, req({ stacks: ["backend"] }))).toEqual(["backend"]);
    const down = resolveTargets(m, req({ kind: "down", stacks: ["infra"], withDependents: true }));
    expect(down[down.length - 1]).toBe("infra");
    expect(down).toEqual(expect.arrayContaining(["backend", "edge"]));
  });

  it("switch-mode: para o modo atual (em ordem inversa) e sobe no novo", () => {
    const states = { infra: state("infra", "prod"), backend: state("backend", "dev"), frontend: state("frontend", null, "down") };
    const plan = buildPlan(m, req({ kind: "switch-mode", mode: "prod", stacks: ["backend", "frontend"] }), states);
    const kinds = plan.steps.map((s) => `${s.kind}:${s.stack}`);
    expect(kinds.slice(0, 2)).toEqual(["stop-watch:backend", "compose-down:backend"]);
    expect(kinds).not.toContain("compose-down:frontend");
    expect(kinds).toContain("compose-up:backend");
    expect(plan.steps.find((s) => s.kind === "compose-up" && s.stack === "backend")?.mode).toBe("prod");
  });

  it("switch-mode sem modo detectado assume o modo oposto", () => {
    const plan = buildPlan(m, req({ kind: "switch-mode", mode: "dev", stacks: ["infra"] }), { infra: state("infra", null) });
    expect(plan.steps.find((s) => s.kind === "compose-down")?.mode).toBe("prod");
  });

  it("profiles opcionais só entram nas stacks que os declaram", () => {
    const plan = buildPlan(m, req({ profiles: ["admin"] }));
    expect(plan.steps.find((s) => s.stack === "infra")?.profiles).toEqual(["admin"]);
    expect(plan.steps.find((s) => s.stack === "backend")?.profiles).toEqual([]);
  });

  it("stack desconhecida e status", () => {
    expect(() => buildPlan(m, req({ stacks: ["nada"] }))).toThrow(PlanError);
    expect(() => buildPlan(m, req({ stacks: [] }))).toThrow(PlanError);
    expect(buildPlan(m, req({ kind: "status" })).steps).toEqual([]);
  });

  it("ids de passo são únicos e ordenados", () => {
    const ids = buildPlan(m, req()).steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe("derrubar remove também os serviços de profiles opcionais", () => {
  it("compose-down leva os profiles declarados pela stack (ex.: pgAdmin no profile admin)", () => {
    const m = manifest();
    const plan = buildPlan(m, { kind: "down", stacks: ["infra"], mode: "dev" });
    expect(plan.steps.find((s) => s.kind === "compose-down")?.profiles).toEqual(["admin"]);
    expect(plan.steps.find((s) => s.kind === "compose-down")?.args).toEqual(["down"]);
  });
});
