import { describe, expect, it, vi } from "vitest";
import type { EngineEvent } from "../src/engine/run/bus";
import type { ActionRequest } from "../src/engine/types";
import { FakeDocker, fakeSpawn, makeEngine } from "./helpers";

const INFRA = ["grample-postgres", "grample-pgbouncer", "grample-redis"];
const BY_PROJECT: Record<string, string[]> = {
  "grample-infra": INFRA,
  "grample-backend": ["grample-node"],
  "grample-edge": ["grample-openresty"],
  "grample-gl-server": ["grample-gl-server"],
  "grample-frontend": ["grample-frontend"],
};
const req = (over: Partial<ActionRequest> = {}): ActionRequest => ({ kind: "up", stacks: ["infra"], mode: "prod", ...over });

function startOnUp(docker: FakeDocker) {
  docker.handler = (target, args) => {
    const mode = target.files.some((f) => f.includes("dev")) ? "dev" : "prod";
    if (args[0] === "up") docker.upIn(mode, ...(BY_PROJECT[target.project] ?? []));
    if (args[0] === "down") for (const n of BY_PROJECT[target.project] ?? []) docker.states.delete(n);
  };
}

describe("executor", () => {
  it("executa o plano, grava job, passos e auditoria e emite eventos em ordem", async () => {
    const docker = new FakeDocker();
    startOnUp(docker);
    const { engine } = makeEngine({ docker });
    const events: EngineEvent[] = [];
    engine.bus.on((e) => events.push(e));
    const res = await engine.run(req());
    expect(res.status).toBe("ok");
    expect(res.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
    expect(docker.calls[0]!.args).toEqual(["compose", "-p", "grample-infra", "-f", "compose.base.yml", "-f", "compose.prod.yml", "up", "-d"]);
    const job = engine.store.getJob(res.jobId)!;
    expect(job.status).toBe("ok");
    expect(job.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
    expect(engine.store.listAudit().map((a) => a.event).sort()).toEqual(["job.finished", "job.started"]);
    expect(events.map((e) => e.type)).toEqual(["job.started", "step.started", "step.finished", "step.started", "step.finished", "job.finished"]);
  });

  it("encaminha linhas do compose como eventos de log", async () => {
    const docker = new FakeDocker();
    docker.handler = (target, args, options) => {
      options?.onLine?.("Container grample-postgres Started", "stderr");
      if (args[0] === "up") docker.upIn("prod", ...(BY_PROJECT[target.project] ?? []));
    };
    const { engine } = makeEngine({ docker });
    const logs: string[] = [];
    engine.bus.on((e) => e.type === "step.log" && logs.push(e.line));
    const res = await engine.run(req());
    expect(logs).toContain("Container grample-postgres Started");
    expect(engine.store.getJob(res.jobId)!.steps[0]!.log).toContain("Started");
  });

  it("falha no compose: marca o passo, pula o restante e coleta logs do one-shot", async () => {
    const docker = new FakeDocker();
    docker.up(...INFRA);
    docker.handler = (_t, args) => (args[0] === "up" ? { code: 1, stderr: "dependency failed to start: container grample-backend-migrate-1 exited (1)" } : undefined);
    const { engine } = makeEngine({ docker });
    const res = await engine.run(req({ stacks: ["backend"] }));
    expect(res.status).toBe("failed");
    expect(res.steps.map((s) => s.status)).toEqual(["failed", "skipped"]);
    expect(res.steps[0]!.error).toContain("dependency failed");
    const logsCall = docker.calls.find((c) => c.args.includes("logs"));
    expect(logsCall?.args).toContain("migrate");
    expect(engine.store.getJob(res.jobId)!.status).toBe("failed");
  });

  it("falha por timeout do compose", async () => {
    const docker = new FakeDocker();
    docker.handler = () => ({ code: 124, timedOut: true });
    const { engine } = makeEngine({ docker });
    const res = await engine.run(req());
    expect(res.steps[0]!.error).toMatch(/tempo esgotado/);
  });

  describe("espera de saúde", () => {
    const failing = async (setup: (d: FakeDocker) => void) => {
      const docker = new FakeDocker();
      docker.handler = () => setup(docker);
      const made = makeEngine({ docker });
      const res = await made.engine.run(req());
      return { res, clock: made.clock() };
    };

    it("falha rápido quando o container não existe", async () => {
      const { res } = await failing(() => {});
      expect(res.steps[1]).toMatchObject({ status: "failed" });
      expect(res.steps[1]!.error).toMatch(/não existe/);
    });

    it("falha imediatamente quando o container está unhealthy", async () => {
      const { res, clock } = await failing((d) => {
        d.up("grample-postgres", "grample-pgbouncer");
        d.states.set("grample-redis", { status: "running", health: "unhealthy" });
      });
      expect(res.steps[1]!.error).toMatch(/unhealthy/);
      expect(clock).toBe(0);
    });

    it("falha quando o container encerra com código de erro", async () => {
      const { res } = await failing((d) => {
        d.up("grample-postgres", "grample-pgbouncer");
        d.states.set("grample-redis", { status: "exited", exitCode: 137 });
      });
      expect(res.steps[1]!.error).toMatch(/encerrou \(código 137\)/);
    });

    it("detecta loop de reinício", async () => {
      const { res } = await failing((d) => {
        d.up("grample-postgres", "grample-pgbouncer");
        d.states.set("grample-redis", { status: "restarting" });
      });
      expect(res.steps[1]!.error).toMatch(/loop/);
    });

    it("estoura o prazo quando segue em 'starting'", async () => {
      const { res, clock } = await failing((d) => {
        d.up("grample-postgres", "grample-pgbouncer");
        d.states.set("grample-redis", { status: "running", health: "starting" });
      });
      expect(res.steps[1]!.error).toMatch(/tempo esgotado aguardando saúde/);
      expect(clock).toBeGreaterThanOrEqual(90_000);
    });

    it("espera até ficar saudável", async () => {
      const docker = new FakeDocker();
      let polls = 0;
      const original = docker.containers.bind(docker);
      docker.containers = async (names) => {
        polls += 1;
        if (polls === 3) docker.up(...INFRA);
        return original(names);
      };
      docker.handler = () => {
        for (const n of INFRA) docker.states.set(n, { status: "running", health: "starting" });
      };
      const { engine, clock } = makeEngine({ docker });
      const res = await engine.run(req());
      expect(res.status).toBe("ok");
      expect(clock()).toBeGreaterThan(0);
    });
  });

  it("bloqueio das guards não executa nada e fica registrado", async () => {
    const docker = new FakeDocker();
    const { engine } = makeEngine({ role: "server", docker });
    const res = await engine.run(req({ mode: "dev" }));
    expect(res.status).toBe("blocked");
    expect(docker.calls).toEqual([]);
    expect(engine.store.getJob(res.jobId)!.status).toBe("blocked");
    expect(engine.store.listAudit().map((a) => a.event)).toEqual(["job.blocked"]);
  });

  it("um job por stack: o segundo recebe 'locked' enquanto o primeiro roda", async () => {
    const docker = new FakeDocker();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    docker.handler = async (target, args) => {
      if (args[0] === "up") {
        await gate;
        docker.upIn("prod", ...(BY_PROJECT[target.project] ?? []));
      }
    };
    const { engine } = makeEngine({ docker });
    const first = engine.run(req());
    await vi.waitFor(() => expect(docker.calls).toHaveLength(1));
    const second = await engine.run(req());
    expect(second.status).toBe("locked");
    expect(engine.store.getJob(second.jobId)!.status).toBe("locked");
    release();
    expect((await first).status).toBe("ok");
    expect((await engine.run(req())).status).toBe("ok");
  });

  describe("modo dev com watch", () => {
    it("sobe o watch pelo supervisor e para com o down", async () => {
      const { spawned, supervisor } = fakeSpawn("stay");
      const docker = new FakeDocker();
      docker.upIn("prod", ...INFRA);
      docker.upIn("dev", "grample-node");
      const { engine } = makeEngine({ docker, supervisor });
      const res = await engine.run(req({ stacks: ["backend"], mode: "dev" }));
      expect(res.status).toBe("ok");
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.cmd).toBe("docker");
      expect(spawned[0]!.args).toEqual(["compose", "-p", "grample-backend", "-f", "compose.base.yml", "-f", "compose.dev.yml", "watch"]);
      expect(supervisor.isRunning("backend:watch")).toBe(true);
      const down = await engine.run({ kind: "down", stacks: ["backend"], mode: "dev" });
      expect(down.status).toBe("ok");
      expect(supervisor.isRunning("backend:watch")).toBe(false);
      expect(docker.calls.at(-1)!.args).toContain("down");
    });

    it("falha quando o watch encerra logo ao iniciar", async () => {
      const { supervisor } = fakeSpawn("exit");
      const docker = new FakeDocker();
      docker.upIn("prod", ...INFRA);
      const { engine } = makeEngine({ docker, supervisor });
      const res = await engine.run(req({ stacks: ["backend"], mode: "dev" }));
      expect(res.status).toBe("failed");
      expect(res.steps[0]!.error).toMatch(/watch encerrou/);
      expect(res.steps[1]!.status).toBe("skipped");
    });
  });

  it("switch-mode: derruba no modo antigo e sobe no novo, na ordem", async () => {
    const { supervisor } = fakeSpawn("stay");
    const docker = new FakeDocker();
    startOnUp(docker);
    docker.upIn("prod", ...INFRA);
    docker.upIn("dev", "grample-node");
    const { engine } = makeEngine({ docker, supervisor });
    await supervisor.start("backend:watch", "docker", ["compose", "watch"]);
    const res = await engine.run({ kind: "switch-mode", stacks: ["backend"], mode: "prod" });
    expect(res.status).toBe("ok");
    const calls = docker.calls.map((c) => c.args.filter((a) => ["down", "up"].includes(a))[0] + ":" + (c.args.includes("compose.dev.yml") ? "dev" : "prod"));
    expect(calls).toEqual(["down:dev", "up:prod"]);
    expect(supervisor.isRunning("backend:watch")).toBe(false);
  });

  it("exceções inesperadas em um passo viram falha do passo", async () => {
    const docker = new FakeDocker();
    docker.handler = () => {
      throw new Error("docker explodiu");
    };
    const { engine } = makeEngine({ docker });
    const res = await engine.run(req());
    expect(res.status).toBe("failed");
    expect(res.steps[0]!.error).toBe("docker explodiu");
    expect(engine.locks.holder("infra")).toBeUndefined();
  });
});
