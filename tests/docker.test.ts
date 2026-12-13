import { describe, expect, it } from "vitest";
import { composeArgs, composeTarget, createDocker } from "../src/engine/docker/docker";
import type { Exec, RunResult } from "../src/engine/host/shell";
import { manifest } from "./helpers";

const res = (over: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...over });
const scripted = (map: (args: string[]) => RunResult): { exec: Exec; calls: string[][] } => {
  const calls: string[][] = [];
  return { calls, exec: async (_cmd, args) => (calls.push(args), map(args)) };
};

describe("docker port", () => {
  it("monta os argumentos do compose com projeto, arquivos e profiles", () => {
    const stack = manifest().stacks.find((s) => s.id === "infra")!;
    const target = composeTarget(stack, "prod", ["admin", "inexistente"]);
    expect(target.profiles).toEqual(["admin"]);
    expect(composeArgs(target, ["up", "-d"])).toEqual([
      "compose", "-p", "grample-infra", "-f", "compose.base.yml", "-f", "compose.prod.yml", "--profile", "admin", "up", "-d",
    ]);
  });

  it("info: CLI ausente", async () => {
    const d = createDocker(scripted(() => res({ code: 127, stderr: "spawn docker ENOENT" })).exec);
    expect(await d.info()).toMatchObject({ cli: false, daemon: false });
  });

  it("info: daemon parado", async () => {
    const d = createDocker(scripted((a) => (a[0] === "version" ? res({ code: 1, stderr: "Cannot connect to the Docker daemon\nmais" }) : res({ stdout: "2.40.0\n" }))).exec);
    expect(await d.info()).toMatchObject({ cli: true, daemon: false, composeVersion: "2.40.0", error: "Cannot connect to the Docker daemon" });
  });

  it("info: tudo ok", async () => {
    const d = createDocker(scripted((a) => res({ stdout: a[0] === "version" ? "28.1.0\n" : "v2.37.1\n" })).exec);
    expect(await d.info()).toEqual({ cli: true, daemon: true, serverVersion: "28.1.0", composeVersion: "v2.37.1" });
  });

  it("containers: mapeia estado, saúde, arquivos do compose e ausentes", async () => {
    const payload = JSON.stringify([
      {
        Name: "/grample-node",
        Config: { Image: "grample-node:dev", Labels: { "com.docker.compose.project.config_files": "/a/compose.base.yml,/a/compose.dev.yml" } },
        State: { Status: "running", ExitCode: 0, Health: { Status: "healthy" } },
      },
    ]);
    const d = createDocker(scripted(() => res({ code: 1, stdout: payload, stderr: "No such object: grample-redis" })).exec);
    const out = await d.containers(["grample-node", "grample-redis"]);
    expect(out["grample-node"]).toMatchObject({ exists: true, status: "running", health: "healthy", configFiles: ["/a/compose.base.yml", "/a/compose.dev.yml"], image: "grample-node:dev" });
    expect(out["grample-redis"]).toMatchObject({ exists: false, status: "missing" });
  });

  it("containers: saída inválida não derruba", async () => {
    const d = createDocker(scripted(() => res({ stdout: "não é json" })).exec);
    expect((await d.containers(["x"]))["x"]!.exists).toBe(false);
  });

  it("composeConfig: erro e sucesso", async () => {
    const stack = manifest().stacks[0]!;
    const target = composeTarget(stack, "prod");
    const bad = createDocker(scripted(() => res({ code: 1, stderr: "required variable POSTGRES_PASSWORD is missing a value" })).exec);
    expect(await bad.composeConfig(target)).toEqual({ ok: false, error: "required variable POSTGRES_PASSWORD is missing a value" });
    const good = createDocker(scripted(() => res({ stdout: JSON.stringify({ services: { a: {} } }) })).exec);
    expect(await good.composeConfig(target)).toEqual({ ok: true, config: { services: { a: {} } } });
  });

  it("cria a rede e devolve a primeira linha do erro", async () => {
    const ok = createDocker(scripted(() => res()).exec);
    expect(await ok.networkCreate("grample_net")).toEqual({ ok: true });
    const bad = createDocker(scripted(() => res({ code: 1, stderr: "Error response from daemon: network with name grample_net already exists\nmais" })).exec);
    expect(await bad.networkCreate("grample_net")).toEqual({ ok: false, error: "Error response from daemon: network with name grample_net already exists" });
  });

  it("rede e volume: existência pelo código de retorno", async () => {
    const d = createDocker(scripted((a) => res({ code: a[1] === "inspect" && a[2] === "grample_net" ? 0 : 1 })).exec);
    expect(await d.networkExists("grample_net")).toBe(true);
    expect(await d.volumeExists("nada")).toBe(false);
  });
});
