import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine/engine";
import type { Guard } from "../src/engine/guards/types";
import { JobStore } from "../src/engine/store/store";
import type { ActionRequest, Finding } from "../src/engine/types";
import { FakeDocker, FakeFs, GB, TOKEN, makeEngine, manifest, profile, seedFs } from "./helpers";

const up = (over: Partial<ActionRequest> = {}): ActionRequest => ({ kind: "up", stacks: ["infra"], mode: "dev", ...over });
const of = (findings: Finding[], guard: string) => findings.filter((f) => f.guard === guard);

describe("guards", () => {
  it("cenário saudável não gera achados", async () => {
    const { engine } = makeEngine();
    const res = await engine.check(up());
    expect(res.findings).toEqual([]);
    expect(res.blocked).toBe(false);
  });

  describe("os-profile", () => {
    it("bloqueia dev no servidor", async () => {
      const { engine } = makeEngine({ role: "server" });
      const f = of((await engine.check(up({ mode: "dev" }))).findings, "os-profile");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "block" });
    });

    it("permite prod no servidor sem achados do perfil", async () => {
      const { engine } = makeEngine({ role: "server" });
      expect(of((await engine.check(up({ mode: "prod" }))).findings, "os-profile")).toEqual([]);
    });

    it("avisa sobre prod em máquina de dev", async () => {
      const { engine } = makeEngine({ role: "dev" });
      expect(of((await engine.check(up({ mode: "prod" }))).findings, "os-profile")[0]).toMatchObject({ severity: "warn" });
    });

    it("allowDevOnServer troca o bloqueio por aviso", async () => {
      const { engine } = makeEngine({ role: "server", allowDevOnServer: true });
      expect(of((await engine.check(up({ mode: "dev" }))).findings, "os-profile")[0]).toMatchObject({ severity: "warn" });
    });
  });

  describe("docker-available", () => {
    it("bloqueia sem CLI, sem daemon e sem compose", async () => {
      for (const info of [
        { cli: false, daemon: false, serverVersion: null, composeVersion: null },
        { cli: true, daemon: false, serverVersion: null, composeVersion: null, error: "parado" },
        { cli: true, daemon: true, serverVersion: "28", composeVersion: null },
      ]) {
        const docker = new FakeDocker();
        docker.infoValue = info;
        const { engine } = makeEngine({ docker });
        const f = of((await engine.check(up())).findings, "docker-available");
        expect(f).toHaveLength(1);
        expect(f[0]!.severity).toBe("block");
      }
    });

    it("exige Compose 2.22 só quando há stack com watch em dev", async () => {
      const docker = new FakeDocker();
      docker.infoValue = { cli: true, daemon: true, serverVersion: "28", composeVersion: "2.10.0" };
      const { engine } = makeEngine({ docker });
      expect(of((await engine.check(up({ stacks: ["backend"], withDeps: true }))).findings, "docker-available")[0]?.message).toMatch(/2\.22/);
      expect(of((await engine.check(up({ stacks: ["infra"] }))).findings, "docker-available")).toEqual([]);
    });
  });

  it("network-exists bloqueia quando a rede falta", async () => {
    const docker = new FakeDocker();
    docker.networks.clear();
    const { engine } = makeEngine({ docker });
    const f = of((await engine.check(up())).findings, "network-exists");
    expect(f[0]).toMatchObject({ severity: "block", hint: "docker network create grample_net" });
  });

  it("stack-files bloqueia pasta e arquivo ausentes", async () => {
    const m = manifest();
    const fs = seedFs(m);
    fs.files.delete(`${m.stacks[0]!.cwd.replace(/\\/g, "/")}/compose.dev.yml`);
    const { engine } = makeEngine({ fs });
    expect(of((await engine.check(up())).findings, "stack-files")[0]?.message).toMatch(/compose\.dev\.yml/);
    const empty = makeEngine({ fs: new FakeFs() });
    expect(of((await empty.engine.check(up())).findings, "stack-files")[0]?.message).toMatch(/Pasta não encontrada/);
    expect(of((await empty.engine.check({ kind: "down", stacks: ["infra"], mode: "dev" })).findings, "stack-files")).toEqual([]);
    const running = new FakeDocker();
    running.up("grample-postgres");
    const live = makeEngine({ fs: new FakeFs(), docker: running });
    expect(of((await live.engine.check({ kind: "down", stacks: ["infra"], mode: "dev" })).findings, "stack-files")[0]?.message).toMatch(/Pasta não encontrada/);
  });

  it("compose-valid propaga o erro do compose config", async () => {
    const docker = new FakeDocker();
    docker.configs.set("grample-infra:dev", { ok: false, error: "required variable POSTGRES_PASSWORD is missing" });
    const { engine } = makeEngine({ docker });
    expect(of((await engine.check(up())).findings, "compose-valid")[0]?.message).toMatch(/POSTGRES_PASSWORD/);
  });

  describe("env-required", () => {
    it("bloqueia .env ausente quando há chaves obrigatórias", async () => {
      const m = manifest();
      const fs = seedFs(m);
      fs.files.delete(`${m.stacks[0]!.cwd.replace(/\\/g, "/")}/.env`);
      const { engine } = makeEngine({ fs });
      expect(of((await engine.check(up())).findings, "env-required")[0]?.message).toMatch(/não encontrado/);
    });

    it("bloqueia chave obrigatória vazia", async () => {
      const m = manifest();
      const fs = seedFs(m).set(`${m.stacks[0]!.cwd}/.env`, "POSTGRES_PASSWORD=\nREDIS_PASSWORD=ok");
      const { engine } = makeEngine({ fs });
      const f = of((await engine.check(up())).findings, "env-required");
      expect(f[0]).toMatchObject({ severity: "block" });
      expect(f[0]!.message).toContain("POSTGRES_PASSWORD");
    });

    it("avisa sobre chaves do .env.example ausentes", async () => {
      const m = manifest();
      const fs = seedFs(m).set(`${m.stacks[0]!.cwd}/.env.example`, "POSTGRES_PASSWORD=\nREDIS_PASSWORD=\nEXTRA=1");
      const { engine } = makeEngine({ fs });
      const f = of((await engine.check(up())).findings, "env-required");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "warn" });
      expect(f[0]!.message).toContain("EXTRA");
    });
  });

  it("mode-exclusive bloqueia up em outro modo, mas não switch-mode", async () => {
    const docker = new FakeDocker();
    docker.upIn("dev", "grample-node");
    const { engine } = makeEngine({ docker });
    const blocked = await engine.check(up({ stacks: ["backend"], mode: "prod", withDeps: false }));
    expect(of(blocked.findings, "mode-exclusive")[0]).toMatchObject({ severity: "block", stack: "backend" });
    const sw = await engine.check({ kind: "switch-mode", stacks: ["backend"], mode: "prod" });
    expect(of(sw.findings, "mode-exclusive")).toEqual([]);
  });

  describe("deps-healthy", () => {
    it("bloqueia quando dependência dura está parada e libera com withDeps", async () => {
      const { engine } = makeEngine();
      const alone = await engine.check(up({ stacks: ["backend"] }));
      expect(of(alone.findings, "deps-healthy")[0]).toMatchObject({ severity: "block", stack: "backend" });
      const withDeps = await engine.check(up({ stacks: ["backend"], withDeps: true }));
      expect(of(withDeps.findings, "deps-healthy")).toEqual([]);
      expect(withDeps.plan.targets).toEqual(["infra", "backend"]);
    });

    it("considera apenas os containers listados na dependência", async () => {
      const docker = new FakeDocker();
      docker.up("grample-postgres", "grample-pgbouncer");
      docker.states.set("grample-redis", { status: "running", health: "starting" });
      const { engine } = makeEngine({ docker });
      expect(of((await engine.check(up({ stacks: ["edge"] }))).findings, "deps-healthy").some((f) => f.severity === "block")).toBe(true);
      docker.up("grample-redis");
      expect(of((await engine.check(up({ stacks: ["edge"] }))).findings, "deps-healthy").some((f) => f.severity === "block")).toBe(false);
    });

    it("dependência mole gera só aviso", async () => {
      const docker = new FakeDocker();
      docker.up("grample-redis");
      const { engine } = makeEngine({ docker });
      const f = of((await engine.check(up({ stacks: ["edge"] }))).findings, "deps-healthy");
      expect(f.length).toBeGreaterThan(0);
      expect(f.every((x) => x.severity === "warn")).toBe(true);
    });
  });

  describe("dependents-stopped", () => {
    it("bloqueia derrubar a infra com backend rodando e libera em cascata", async () => {
      const docker = new FakeDocker();
      docker.up("grample-postgres", "grample-pgbouncer", "grample-redis", "grample-node");
      const { engine } = makeEngine({ docker });
      const blocked = await engine.check({ kind: "down", stacks: ["infra"], mode: "dev" });
      expect(of(blocked.findings, "dependents-stopped").some((f) => f.severity === "block")).toBe(true);
      const cascade = await engine.check({ kind: "down", stacks: ["infra"], mode: "dev", withDependents: true });
      expect(of(cascade.findings, "dependents-stopped")).toEqual([]);
      expect(cascade.plan.targets[cascade.plan.targets.length - 1]).toBe("infra");
    });

    it("dependente mole rodando gera aviso", async () => {
      const docker = new FakeDocker();
      docker.up("grample-node", "grample-frontend");
      const { engine } = makeEngine({ docker });
      const f = of((await engine.check({ kind: "down", stacks: ["backend"], mode: "dev" })).findings, "dependents-stopped");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "warn" });
    });
  });

  describe("ports-public", () => {
    const cfg = (docker: FakeDocker, project: string, ports: { host_ip?: string; published?: string }[]) =>
      docker.configs.set(`${project}:prod`, { ok: true, config: { services: { svc: { ports } }, volumes: {} } });

    it("bloqueia porta publicada em todas as interfaces no servidor", async () => {
      const docker = new FakeDocker();
      cfg(docker, "grample-gl", [{ host_ip: "0.0.0.0", published: "2000" }]);
      const { engine } = makeEngine({ role: "server", docker });
      const f = of((await engine.check(up({ stacks: ["gl"], mode: "prod", withDeps: true }))).findings, "ports-public");
      expect(f[0]).toMatchObject({ severity: "block", stack: "gl" });
    });

    it("trata ausência de host_ip como pública", async () => {
      const docker = new FakeDocker();
      cfg(docker, "grample-gl", [{ published: "2000" }]);
      const { engine } = makeEngine({ role: "server", docker });
      expect(of((await engine.check(up({ stacks: ["gl"], mode: "prod", withDeps: true }))).findings, "ports-public")).toHaveLength(1);
    });

    it("permite 127.0.0.1 e as portas públicas declaradas do edge", async () => {
      const docker = new FakeDocker();
      cfg(docker, "grample-gl", [{ host_ip: "127.0.0.1", published: "2000" }]);
      cfg(docker, "grample-edge", [{ host_ip: "0.0.0.0", published: "80" }, { host_ip: "::", published: "443" }]);
      const { engine } = makeEngine({ role: "server", docker });
      const res = await engine.check(up({ stacks: ["gl", "edge"], mode: "prod", withDeps: true }));
      expect(of(res.findings, "ports-public")).toEqual([]);
    });

    it("não se aplica em máquina de dev", async () => {
      const docker = new FakeDocker();
      cfg(docker, "grample-gl", [{ host_ip: "0.0.0.0", published: "2000" }]);
      const { engine } = makeEngine({ role: "dev", docker });
      expect(of((await engine.check(up({ stacks: ["gl"], mode: "prod", withDeps: true }))).findings, "ports-public")).toEqual([]);
    });
  });

  describe("volumes-external", () => {
    const withVolumes = (docker: FakeDocker, volumes: Record<string, { name?: string; external?: boolean }>) =>
      docker.configs.set("grample-infra:prod", { ok: true, config: { services: {}, volumes } });

    it("bloqueia volume externo inexistente", async () => {
      const docker = new FakeDocker();
      withVolumes(docker, { grample_pg_data: { external: true, name: "grample-backend_grample_pg_data" } });
      const { engine } = makeEngine({ docker });
      const f = of((await engine.check(up({ mode: "prod" }))).findings, "volumes-external");
      expect(f[0]).toMatchObject({ severity: "block" });
      expect(f[0]!.message).toContain("grample-backend_grample_pg_data");
    });

    it("passa quando o volume existe e avisa quando não é externo", async () => {
      const docker = new FakeDocker();
      docker.volumes.add("grample-backend_grample_pg_data");
      withVolumes(docker, { grample_pg_data: { external: true, name: "grample-backend_grample_pg_data" }, outro: {} });
      const { engine } = makeEngine({ docker });
      const f = of((await engine.check(up({ mode: "prod" }))).findings, "volumes-external");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "warn" });
    });

    it("ignora stacks sem estado e modo dev", async () => {
      const docker = new FakeDocker();
      withVolumes(docker, { x: { external: true, name: "nao-existe" } });
      const { engine } = makeEngine({ docker });
      expect(of((await engine.check(up({ mode: "dev" }))).findings, "volumes-external")).toEqual([]);
    });
  });

  describe("destructive-volumes", () => {
    it("bloqueia remover volumes de stack com dados", async () => {
      const { engine } = makeEngine({ role: "dev" });
      const f = of((await engine.check({ kind: "down", stacks: ["infra"], mode: "dev", removeVolumes: true })).findings, "destructive-volumes");
      expect(f[0]).toMatchObject({ severity: "block" });
    });

    it("em dev avisa nas demais, no servidor bloqueia", async () => {
      const dev = makeEngine({ role: "dev" });
      expect(of((await dev.engine.check({ kind: "down", stacks: ["gl"], mode: "dev", removeVolumes: true })).findings, "destructive-volumes")[0]).toMatchObject({ severity: "warn" });
      const server = makeEngine({ role: "server" });
      expect(of((await server.engine.check({ kind: "down", stacks: ["gl"], mode: "prod", removeVolumes: true })).findings, "destructive-volumes")[0]).toMatchObject({ severity: "block" });
    });

    it("sem removeVolumes não interfere", async () => {
      const { engine } = makeEngine();
      expect(of((await engine.check({ kind: "down", stacks: ["infra"], mode: "dev" })).findings, "destructive-volumes")).toEqual([]);
    });
  });

  describe("shared-env", () => {
    const run = async (mutate: (fs: FakeFs, m: ReturnType<typeof manifest>) => void, stacks = ["edge"]) => {
      const m = manifest();
      const fs = seedFs(m);
      mutate(fs, m);
      const { engine } = makeEngine({ fs });
      return of((await engine.check(up({ stacks, withDeps: true }))).findings, "shared-env");
    };
    const envPath = (m: ReturnType<typeof manifest>, id: string) => `${m.stacks.find((s) => s.id === id)!.cwd}/.env`;

    it("passa quando os tokens são iguais e longos", async () => {
      expect(await run(() => {})).toEqual([]);
    });

    it("bloqueia tokens diferentes sem vazar o valor", async () => {
      const f = await run((fs, m) => fs.set(envPath(m, "backend"), `DIRECT_URL=x\nREDIS_PASSWORD=${"z".repeat(40)}`));
      expect(f).toHaveLength(1);
      expect(f[0]!.message).toMatch(/difere/);
      expect(JSON.stringify(f)).not.toContain(TOKEN);
    });

    it("bloqueia token curto e token ausente", async () => {
      const short = await run((fs, m) => {
        for (const id of ["infra", "backend", "edge"]) fs.set(envPath(m, id), "REDIS_PASSWORD=curto\nDIRECT_URL=x\nPOSTGRES_PASSWORD=x\nAPI_URL=x\nREDIS_HOST=x");
      });
      expect(short.some((f) => /menos de 16/.test(f.message))).toBe(true);
      const missing = await run((fs, m) => fs.set(envPath(m, "edge"), "GL_EDGE_TOKEN=x"), ["edge"]);
      expect(missing.some((f) => /ausente em 'edge'/.test(f.message))).toBe(true);
    });

    it("ignora stacks fora do alvo que ainda não têm o token", async () => {
      const f = await run((fs, m) => {
        for (const id of ["backend"]) fs.files.delete(envPath(m, id).replace(/\\/g, "/"));
      }, ["edge"]);
      expect(f).toEqual([]);
    });
  });

  describe("disk-space", () => {
    it("bloqueia abaixo de 5 GB, avisa abaixo de 10 GB e ignora quando desconhecido", async () => {
      expect(of((await makeEngine({ free: 3 * GB }).engine.check(up())).findings, "disk-space")[0]).toMatchObject({ severity: "block" });
      expect(of((await makeEngine({ free: 8 * GB }).engine.check(up())).findings, "disk-space")[0]).toMatchObject({ severity: "warn" });
      expect(of((await makeEngine({ free: null }).engine.check(up())).findings, "disk-space")).toEqual([]);
    });
  });

  it("uma guard que lança exceção vira bloqueio em vez de derrubar a checagem", async () => {
    const boom: Guard = { id: "boom", title: "boom", kinds: ["up"], run: () => { throw new Error("falha interna"); } };
    const m = manifest();
    const engine = new Engine({ manifest: m, profile: profile("dev"), docker: new FakeDocker(), fs: seedFs(m), store: new JobStore(), guards: [boom] });
    const res = await engine.check(up());
    expect(res.blocked).toBe(true);
    expect(res.findings[0]?.message).toMatch(/falha interna/);
  });

  it("bloqueios aparecem antes dos avisos", async () => {
    const docker = new FakeDocker();
    docker.networks.clear();
    const { engine } = makeEngine({ role: "dev", docker });
    const res = await engine.check(up({ mode: "prod" }));
    const severities = res.findings.map((f) => f.severity);
    expect(severities.indexOf("block")).toBeLessThan(severities.indexOf("warn"));
  });
});
