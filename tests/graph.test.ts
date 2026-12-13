import { describe, expect, it } from "vitest";
import { CycleError, fullOrder, hardOrder, transitive } from "../src/engine/graph";
import { manifest } from "./helpers";

const node = (id: string, deps: [string, "hard" | "soft"][] = []) => ({ id, dependsOn: deps.map(([stack, type]) => ({ stack, type })) });

describe("graph", () => {
  const stacks = manifest().stacks;

  it("hardOrder coloca a infra antes de quem depende dela", () => {
    const order = hardOrder(stacks);
    for (const id of ["backend", "edge", "gl"]) expect(order.indexOf("infra")).toBeLessThan(order.indexOf(id));
  });

  it("fullOrder respeita dependências moles quando não há ciclo", () => {
    const order = fullOrder(stacks);
    expect(order.indexOf("backend")).toBeLessThan(order.indexOf("gl"));
    expect(order.indexOf("backend")).toBeLessThan(order.indexOf("frontend"));
    expect(order.indexOf("gl")).toBeLessThan(order.indexOf("edge"));
    expect(order.indexOf("frontend")).toBeLessThan(order.indexOf("edge"));
    expect(new Set(order).size).toBe(stacks.length);
  });

  it("ignora arestas moles que criariam ciclo", () => {
    const order = fullOrder([node("a", [["b", "soft"]]), node("b", [["a", "soft"]])]);
    expect(order).toEqual(["b", "a"]);
  });

  it("lança CycleError em ciclo duro", () => {
    expect(() => hardOrder([node("a", [["b", "hard"]]), node("b", [["a", "hard"]])])).toThrow(CycleError);
  });

  it("calcula dependentes e dependências transitivas", () => {
    expect(transitive(stacks, "infra", "dependents", ["hard"]).sort()).toEqual(["backend", "edge"]);
    expect(transitive(stacks, "backend", "dependencies", ["hard"])).toEqual(["infra"]);
    expect(transitive(stacks, "edge", "dependencies", ["hard", "soft"])).toContain("backend");
  });
});
