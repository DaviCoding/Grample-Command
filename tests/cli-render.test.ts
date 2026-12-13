import { describe, expect, it } from "vitest";
import { isBuildNoise } from "../cli/render";

describe("ruído do build no CLI", () => {
  it("oculta o progresso do BuildKit e linhas em branco", () => {
    for (const line of ["", "   ", "#7 [dev  1/10] FROM docker.io/library/node:24-alpine", "#12 exporting layers done", "#10 CACHED", "#5 sha256:abc 3.15MB / 57.63MB 3.3s"]) {
      expect(isBuildNoise(line)).toBe(true);
    }
  });

  it("mantém estado dos containers, avisos, erros e mensagens do watch", () => {
    for (const line of [
      " Container grample-node Started",
      "Watch enabled",
      "Image grample-node:dev Built",
      "#10 ERROR: process \"/bin/sh -c pnpm install\" did not complete successfully",
      "#9 failed to solve",
      "#4 WARN deprecated",
      'time="2026-12-05" level=warning msg="path also declared by a bind mount"',
      "Encerrando watch anterior sem processo pai (PID 11052)",
    ]) {
      expect(isBuildNoise(line)).toBe(false);
    }
  });
});
