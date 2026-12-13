import { describe, expect, it } from "vitest";
import { buildPlan } from "../src/engine/plan/planner";
import type { ActionRequest } from "../src/engine/types";
import { FakeDocker, FakeProcesses, fakeSpawn, makeEngine, manifest } from "./helpers";

const INFRA = ["grample-postgres", "grample-pgbouncer", "grample-redis"];
const LOCK = 'cannot take exclusive lock for project "grample-backend": process with PID 25100 is still running';
const WATCHER = { pid: 25100, ppid: 999, cmd: "C:\\Docker\\docker-compose.exe compose -p grample-backend -f compose.base.yml -f compose.dev.yml watch" };
const up: ActionRequest = { kind: "up", stacks: ["backend"], mode: "dev" };

function setup(plans: Parameters<typeof fakeSpawn>[0], procs = new FakeProcesses()) {
  const { spawned, supervisor } = fakeSpawn(plans);
  const docker = new FakeDocker();
  docker.upIn("prod", ...INFRA);
  docker.upIn("dev", "grample-node");
  const made = makeEngine({ docker, supervisor, processes: procs });
  return { ...made, spawned, procs, docker };
}

describe("watch em modo dev", () => {
  it("reaproveita o lugar de um watch órfão (sem processo pai) e tenta de novo", async () => {
    const procs = new FakeProcesses();
    procs.procs = [WATCHER];
    const { engine, spawned } = setup([{ mode: "exit", lines: [LOCK] }, { mode: "stay" }], procs);
    const res = await engine.run(up);
    expect(res.status).toBe("ok");
    expect(procs.killed).toEqual([25100]);
    expect(spawned).toHaveLength(2);
  });

  it("ignora o próprio watch que acabou de falhar ao procurar outros", async () => {
    const procs = new FakeProcesses();
    procs.procs = [
      { pid: 5100, ppid: 5000, cmd: "docker compose -p grample-backend -f compose.base.yml -f compose.dev.yml watch" },
      { pid: 5101, ppid: 5100, cmd: "docker-compose compose -p grample-backend -f compose.base.yml -f compose.dev.yml watch" },
      WATCHER,
    ];
    const { engine } = setup([{ mode: "exit", lines: [LOCK] }, { mode: "stay" }], procs);
    const res = await engine.run(up);
    expect(res.status).toBe("ok");
    expect(procs.killed).toEqual([25100]);
  });

  it("no Linux, processo reparentado ao init (ppid 1) é órfão", async () => {
    const procs = new FakeProcesses();
    procs.procs = [{ pid: 1140, ppid: 1, cmd: "docker compose -p grample-backend -f a.yml watch" }];
    procs.aliveSet.add(1);
    const { engine } = setup([{ mode: "exit", lines: [LOCK] }, { mode: "stay" }], procs);
    expect((await engine.run(up)).status).toBe("ok");
    expect(procs.killed).toEqual([1140]);
  });

  it("não encerra um watch cujo processo pai ainda está vivo e explica o que fazer", async () => {
    const procs = new FakeProcesses();
    procs.procs = [WATCHER];
    procs.aliveSet.add(999);
    const { engine, spawned } = setup([{ mode: "exit", lines: [LOCK] }], procs);
    const res = await engine.run(up);
    expect(res.status).toBe("failed");
    expect(procs.killed).toEqual([]);
    expect(spawned).toHaveLength(1);
    expect(res.steps[0]!.error).toContain("PID 25100");
    expect(res.steps[0]!.error).toContain("pnpm cli down backend");
  });

  it("sem processo identificado, mantém a mensagem genérica", async () => {
    const { engine, procs } = setup([{ mode: "exit", lines: [LOCK] }]);
    const res = await engine.run(up);
    expect(res.status).toBe("failed");
    expect(procs.killed).toEqual([]);
    expect(res.steps[0]!.error).toMatch(/watch encerrou \(código 1\)/);
  });

  it("falha do retry também é reportada", async () => {
    const procs = new FakeProcesses();
    procs.procs = [WATCHER];
    const { engine, spawned } = setup([{ mode: "exit", lines: [LOCK] }, { mode: "exit", lines: ["erro de build"] }], procs);
    const res = await engine.run(up);
    expect(res.status).toBe("failed");
    expect(spawned).toHaveLength(2);
    expect(res.steps[0]!.error).toContain("erro de build");
  });

  it("down encerra os watches do projeto, inclusive órfãos, e só deles", async () => {
    const procs = new FakeProcesses();
    procs.procs = [WATCHER, { pid: 777, ppid: 1, cmd: "docker compose -p grample-gl -f a.yml watch" }];
    const { engine } = setup("stay", procs);
    const res = await engine.run({ kind: "down", stacks: ["backend"], mode: "dev" });
    expect(res.status).toBe("ok");
    expect(procs.killed).toEqual([25100]);
  });

  it("container antigo parado não derruba a espera enquanto o watch está construindo", async () => {
    const { engine, docker, clock } = setup("stay");
    docker.states.set("grample-node", { status: "exited", exitCode: 0 });
    let polls = 0;
    const original = docker.containers.bind(docker);
    docker.containers = async (names) => {
      polls += 1;
      if (polls === 4) docker.upIn("dev", "grample-node");
      return original(names);
    };
    const res = await engine.run(up);
    expect(res.status).toBe("ok");
    expect(clock()).toBeGreaterThan(0);
  });

  it("lock que só aparece durante a espera de saúde também é recuperado", async () => {
    const procs = new FakeProcesses();
    procs.procs = [WATCHER];
    const { engine, docker, spawned } = setup([{ mode: "stay", lines: [LOCK] }, { mode: "stay" }], procs);
    docker.states.set("grample-node", { status: "exited", exitCode: 0 });
    let polls = 0;
    const original = docker.containers.bind(docker);
    docker.containers = async (names) => {
      polls += 1;
      if (polls === 2) spawned[0]!.proc.kill();
      if (polls === 5 && spawned.length === 2) docker.upIn("dev", "grample-node");
      return original(names);
    };
    const res = await engine.run(up);
    expect(res.status).toBe("ok");
    expect(procs.killed).toEqual([25100]);
    expect(spawned).toHaveLength(2);
  });

  it("lock tardio com processo pai vivo não encerra nada e orienta o usuário", async () => {
    const procs = new FakeProcesses();
    procs.procs = [WATCHER];
    procs.aliveSet.add(999);
    const { engine, docker, spawned } = setup([{ mode: "stay", lines: [LOCK] }], procs);
    docker.states.set("grample-node", { status: "exited", exitCode: 0 });
    let polls = 0;
    const original = docker.containers.bind(docker);
    docker.containers = async (names) => {
      polls += 1;
      if (polls === 2) spawned[0]!.proc.kill();
      return original(names);
    };
    const res = await engine.run(up);
    expect(res.status).toBe("failed");
    expect(procs.killed).toEqual([]);
    expect(res.steps[1]!.error).toContain("PID 25100");
    expect(res.steps[1]!.error).toContain("pnpm cli down backend");
  });

  it("a recuperação é tentada uma única vez por espera", async () => {
    const procs = new FakeProcesses();
    procs.procs = [WATCHER];
    const { engine, docker, spawned } = setup([{ mode: "stay", lines: [LOCK] }, { mode: "stay", lines: [LOCK] }], procs);
    docker.states.set("grample-node", { status: "exited", exitCode: 0 });
    let polls = 0;
    const original = docker.containers.bind(docker);
    docker.containers = async (names) => {
      polls += 1;
      if (polls === 2) spawned[0]!.proc.kill();
      if (polls === 4) spawned[1]!.proc.kill();
      return original(names);
    };
    const res = await engine.run(up);
    expect(res.status).toBe("failed");
    expect(spawned).toHaveLength(2);
    expect(res.steps[1]!.error).toMatch(/o watch de 'backend' encerrou/);
  });

  it("falha na hora se o watch morre durante a espera", async () => {
    const { engine, docker, spawned, clock } = setup("stay");
    docker.states.set("grample-node", { status: "exited", exitCode: 0 });
    let polls = 0;
    const original = docker.containers.bind(docker);
    docker.containers = async (names) => {
      polls += 1;
      if (polls === 2) spawned[0]!.proc.kill();
      return original(names);
    };
    const res = await engine.run(up);
    expect(res.status).toBe("failed");
    expect(res.steps[1]!.error).toMatch(/o watch de 'backend' encerrou/);
    expect(clock()).toBeLessThan(10_000);
  });

  it("no prazo esgotado mostra as últimas linhas do watch", async () => {
    const { engine, docker, clock } = setup([{ mode: "stay", lines: ["Image grample-node:dev Building", "#8 RUN pnpm install"] }]);
    docker.states.set("grample-node", { status: "exited", exitCode: 0 });
    const res = await engine.run(up);
    expect(res.status).toBe("failed");
    expect(res.steps[1]!.error).toMatch(/tempo esgotado aguardando saúde/);
    expect(res.steps[1]!.error).toContain("#8 RUN pnpm install");
    expect(clock()).toBeGreaterThanOrEqual(600_000);
  });

  it("stacks sem watch continuam falhando rápido com container parado", async () => {
    const docker = new FakeDocker();
    docker.handler = () => {
      docker.up("grample-postgres", "grample-pgbouncer");
      docker.states.set("grample-redis", { status: "exited", exitCode: 1 });
    };
    const { engine } = makeEngine({ docker });
    const res = await engine.run({ kind: "up", stacks: ["infra"], mode: "dev" });
    expect(res.steps[1]!.error).toMatch(/encerrou \(código 1\)/);
  });

  it("o prazo de saúde de stacks com watch é de pelo menos 10 minutos", () => {
    const m = manifest();
    const wait = (stack: string, mode: "dev" | "prod") =>
      buildPlan(m, { kind: "up", stacks: [stack], mode }).steps.find((s) => s.kind === "wait-healthy")!.timeoutSec;
    expect(wait("backend", "dev")).toBe(600);
    expect(wait("backend", "prod")).toBe(180);
    expect(wait("infra", "dev")).toBe(90);
  });
});
