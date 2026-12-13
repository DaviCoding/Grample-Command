import { describe, expect, it } from "vitest";
import { parseManifest } from "../src/engine/manifest/load";
import { pickService } from "../src/engine/tools/tools";
import raw from "../grample.manifest.json";
import { FakeDocker, makeEngine } from "./helpers";

const INFRA = ["grample-postgres", "grample-pgbouncer", "grample-redis"];
const config = (services: Record<string, unknown>) => ({ ok: true as const, config: { services, volumes: {} } as never });

function setup(services: Record<string, unknown>, options: { role?: "server" | "dev"; infraUp?: boolean } = {}) {
  const docker = new FakeDocker();
  if (options.infraUp !== false) docker.upIn(options.role === "server" ? "prod" : "dev", ...INFRA);
  docker.configs.set("grample-infra:dev", config(services));
  docker.configs.set("grample-infra:prod", config(services));
  const made = makeEngine({ docker, role: options.role ?? "dev" });
  return { ...made, docker };
}

const PGADMIN = { pgadmin: { profiles: ["admin"], container_name: "grample-pgadmin", ports: [{ host_ip: "127.0.0.1", published: "5050", target: 80 }] }, postgres: {} };

describe("ferramentas (pgAdmin)", () => {
  it("descobre serviço, container e URL pelo Compose e lista como parado", async () => {
    const { engine } = setup(PGADMIN);
    const [t] = await engine.tools.list();
    expect(t).toMatchObject({ id: "pgadmin", service: "pgadmin", container: "grample-pgadmin", url: "http://127.0.0.1:5050", state: "stopped" });
  });

  it("sobe só o serviço do profile e espera ficar no ar", async () => {
    const { engine, docker } = setup(PGADMIN);
    docker.handler = (_t, args) => {
      if (args.includes("up")) docker.up("grample-pgadmin");
    };
    const r = await engine.tools.start("pgadmin", "web");
    expect(r.ok).toBe(true);
    const call = docker.calls.at(-1)!.args;
    expect(call).toContain("--profile");
    expect(call.slice(-3)).toEqual(["up", "-d", "pgadmin"]);
    expect((await engine.tools.list())[0]!.state).toBe("running");
    expect(engine.store.listAudit(5).some((a) => a.event === "tool.start")).toBe(true);
  });

  it("para removendo só o serviço", async () => {
    const { engine, docker } = setup(PGADMIN);
    docker.up("grample-pgadmin");
    const r = await engine.tools.stop("pgadmin", "web");
    expect(r.ok).toBe(true);
    expect(docker.calls.at(-1)!.args.slice(-4)).toEqual(["rm", "-s", "-f", "pgadmin"]);
  });

  it("não sobe com a stack infra parada", async () => {
    const { engine, docker } = setup(PGADMIN, { infraUp: false });
    const r = await engine.tools.start("pgadmin", "web");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/precisa estar no ar/);
    expect(docker.calls).toHaveLength(0);
  });

  it("no servidor em produção, recusa porta publicada em todas as interfaces", async () => {
    const open = { pgadmin: { profiles: ["admin"], ports: [{ published: "5050", target: 80 }] } };
    const { engine, docker } = setup(open, { role: "server" });
    const r = await engine.tools.start("pgadmin", "web");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/todas as interfaces/);
    expect(docker.calls).toHaveLength(0);
  });

  it("falha do compose volta como erro e fica registrada", async () => {
    const { engine, docker } = setup(PGADMIN);
    docker.handler = () => ({ code: 1, stderr: "pull access denied" });
    const r = await engine.tools.start("pgadmin", "web");
    expect(r.ok).toBe(false);
    expect((await engine.tools.list())[0]!.lastError).toContain("pull access denied");
    expect(engine.tools.isBusy("pgadmin")).toBe(false);
  });

  it("recusa operação concorrente e respeita o lock da stack", async () => {
    const { engine, docker } = setup(PGADMIN);
    const gate = new Promise<void>((resolve) => setTimeout(resolve, 20));
    docker.handler = async (_t, args) => {
      if (args.includes("up")) {
        await gate;
        docker.up("grample-pgadmin");
      }
    };
    const first = engine.tools.start("pgadmin", "web");
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 1));
    expect((await engine.tools.start("pgadmin", "web")).error).toMatch(/em andamento/);
    expect((await first).ok).toBe(true);
  });

  it("sem serviço no profile: indisponível com motivo", async () => {
    const { engine } = setup({ postgres: {} });
    const [t] = await engine.tools.list();
    expect(t!.state).toBe("unavailable");
    expect(t!.detail).toMatch(/Nenhum serviço usa o profile/);
  });
});

describe("pickService", () => {
  const cfg = (s: Record<string, unknown>) => ({ services: s }) as never;
  it("prefere o nome exato, depois o parcial, depois o único do profile", () => {
    expect(pickService(cfg({ a: { profiles: ["admin"] }, pgadmin: { profiles: ["admin"] } }), { id: "pgadmin", profile: "admin" })).toEqual({ ok: true, name: "pgadmin" });
    expect(pickService(cfg({ grample_pgadmin4: { profiles: ["admin"] }, insight: { profiles: ["admin"] } }), { id: "pgadmin", profile: "admin" })).toEqual({ ok: true, name: "grample_pgadmin4" });
    expect(pickService(cfg({ ui: { profiles: ["admin"] } }), { id: "pgadmin", profile: "admin" })).toEqual({ ok: true, name: "ui" });
  });
  it("pede 'service' quando é ambíguo", () => {
    const r = pickService(cfg({ x: { profiles: ["admin"] }, y: { profiles: ["admin"] } }), { id: "pgadmin", profile: "admin" });
    expect(r.ok).toBe(false);
  });
});

describe("manifesto com tools", () => {
  it("valida stack e profile", () => {
    const bad = structuredClone(raw) as unknown as { tools: Record<string, string>[] };
    bad.tools[0]!.profile = "inexistente";
    expect(() => parseManifest(bad, { root: "/apps" })).toThrow(/optionalProfiles/);
    const bad2 = structuredClone(raw) as unknown as { tools: Record<string, string>[] };
    bad2.tools[0]!.stack = "fantasma";
    expect(() => parseManifest(bad2, { root: "/apps" })).toThrow(/desconhecida/);
  });
});
