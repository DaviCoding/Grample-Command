import { describe, expect, it } from "vitest";
import { compareVersions, parseEnv, tail } from "../src/engine/util";

describe("util", () => {
  it("compara versões", () => {
    expect(compareVersions("2.22.0", "2.22.0")).toBe(0);
    expect(compareVersions("2.9.1", "2.22.0")).toBe(-1);
    expect(compareVersions("v5.8.1", "2.22.0")).toBe(1);
    expect(compareVersions("2.40", "2.40.0")).toBe(0);
    expect(compareVersions("2.30.0-desktop.1", "2.30.0")).toBe(0);
  });

  it("lê .env com aspas, comentários e export", () => {
    const env = parseEnv(['# c', 'A=1', 'B="dois = 2"', "C='x'", 'export D=4 # nota', 'E=', 'sem-igual', '=ruim'].join("\n"));
    expect(env).toEqual({ A: "1", B: "dois = 2", C: "x", D: "4", E: "" });
  });

  it("lê .env com CRLF", () => {
    expect(parseEnv("A=1\r\nB=2\r\n")).toEqual({ A: "1", B: "2" });
  });

  it("tail devolve as últimas linhas", () => {
    expect(tail("a\nb\nc\nd", 2)).toBe("c\nd");
  });
});
