import path from "node:path";
import { describe, expect, it } from "vitest";
import { ManifestError, parseManifest } from "../src/engine/manifest/load";
import { isDevOnly } from "../src/engine/manifest/schema";
import raw from "../grample.manifest.json";

const clone = () => structuredClone(raw) as unknown as { stacks: Record<string, any>[] };

describe("manifest", () => {
  it("carrega o manifesto real e resolve os diretórios", () => {
    const m = parseManifest(raw, { root: "/apps" });
    expect(m.stacks).toHaveLength(7);
    expect(m.stacks.find((s) => s.id === "edge")?.cwd).toBe(path.resolve("/apps", "grample-infra/edge"));
    expect(m.stacks.find((s) => s.id === "infra")?.stateful).toBe(true);
  });

  it("stack só de dev: aceita sem prod e recusa quem dependa dela", () => {
    const docs = parseManifest(raw, { root: "/apps" }).stacks.find((s) => s.id === "docs")!;
    expect(isDevOnly(docs)).toBe(true);
    const m = clone();
    m.stacks[1]!.dependsOn.push({ stack: "docs", type: "soft" });
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(/só existe em dev/);
  });

  it("exige root", () => {
    expect(() => parseManifest(raw)).toThrow(ManifestError);
  });

  it("rejeita dependência de stack desconhecida", () => {
    const m = clone();
    m.stacks[1]!.dependsOn[0].stack = "fantasma";
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(/desconhecida/);
  });

  it("rejeita container que não pertence à stack dependida", () => {
    const m = clone();
    m.stacks[1]!.dependsOn[0].containers = ["grample-nao-existe"];
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(/não pertence/);
  });

  it("rejeita ciclo duro", () => {
    const m = clone();
    m.stacks[0]!.dependsOn = [{ stack: "backend", type: "hard" }];
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(/cycle/i);
  });

  it("rejeita container duplicado entre stacks", () => {
    const m = clone();
    m.stacks[2]!.containers = ["grample-node"];
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(/aparece em/);
  });

  it("bloqueia diretório que escapa de root, mas aceita override explícito", () => {
    const m = clone();
    m.stacks[1]!.dir = "../fora";
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(/sai de root/);
    const ok = parseManifest(m, { root: "/apps", dirs: { backend: "/dev/Sandbox/backend" } });
    expect(ok.stacks[1]!.cwd).toBe(path.resolve("/dev/Sandbox/backend"));
  });

  it("valida o nome do projeto compose", () => {
    const m = clone();
    m.stacks[0]!.project = "x'; rm -rf /";
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(ManifestError);
  });

  it("valida nomes de container", () => {
    const m = clone();
    m.stacks[0]!.containers = ["bad name; rm -rf"];
    expect(() => parseManifest(m, { root: "/apps" })).toThrow(ManifestError);
  });
});
