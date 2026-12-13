import { afterEach, describe, expect, it } from "vitest";
import { GET as maintenanceGet, POST as maintenancePost } from "../src/app/api/maintenance/route";
import { GET as status } from "../src/app/api/status/route";
import { setRuntime } from "../src/server/runtime";
import { PASSWORD, body, boot, request, waitFor } from "./server-helpers";
import { watchingSupervisor } from "./fake-watch";

afterEach(() => setRuntime(null));
const none = undefined as never;

async function setup() {
  let b!: Awaited<ReturnType<typeof boot>>;
  const supervisor = watchingSupervisor((project) => {
    for (const s of b.engine!.manifest.stacks) if (s.project === project) for (const c of s.containers) b.docker.states.set(c, { status: "running", health: "healthy" });
  });
  b = await boot({ supervisor });
  const eng = b.engine!;
  const byProject = Object.fromEntries(eng.manifest.stacks.map((s) => [s.project, s.containers]));
  b.docker.handler = (target, args) => {
    const containers = byProject[target.project] ?? [];
    if (args.includes("down")) for (const c of containers) b.docker.states.delete(c);
    if (args.includes("up")) for (const c of containers) b.docker.states.set(c, { status: "running", health: "healthy" });
  };
  for (const s of eng.manifest.stacks) b.docker.up(...s.containers);
  const front = eng.manifest.stacks.find((s) => s.id === "frontend")!;
  b.fs.set(`${front.cwd}/compose.maintenance.yml`, "");
  b.fs.set(`${front.cwd}/compose.offline.yml`, "");
  return b;
}

const post = (cookie: string, payload: Record<string, unknown>) => maintenancePost(request("/api/maintenance", { method: "POST", cookie, body: payload }), none);
const settle = (b: Awaited<ReturnType<typeof setup>>) => waitFor(() => b.rt.pendingJobs.size, (n) => n === 0);

describe("API da manutenção", () => {
  it("exige sessão", async () => {
    await setup();
    expect((await maintenancePost(request("/api/maintenance", { method: "POST", body: { action: "on", scope: "frontend", password: PASSWORD } }), none)).status).toBe(401);
  });

  it("senha errada não inicia nada", async () => {
    const b = await setup();
    expect((await post(b.cookie, { action: "on", scope: "frontend", password: "errada" })).status).toBe(401);
    expect(b.rt.engine!.maintenanceState()).toBeNull();
  });

  it("entra, expõe o estado no status, bloqueia nova entrada e sai", async () => {
    const b = await setup();
    const res = await post(b.cookie, { action: "on", scope: "frontend", password: PASSWORD });
    expect(res.status).toBe(202);
    const started = await body<{ jobId: string; steps: unknown[] }>(res);
    expect(started.jobId).toBeTruthy();
    expect(started.steps.length).toBeGreaterThan(0);
    await settle(b);

    const st = await body<{ maintenance: { scope: string } | null }>(await status(request("/api/status", { cookie: b.cookie }), none));
    expect(st.maintenance).toMatchObject({ scope: "frontend" });
    expect(await body(await maintenanceGet(request("/api/maintenance", { cookie: b.cookie }), none))).toMatchObject({ active: { scope: "frontend" } });

    expect((await post(b.cookie, { action: "on", scope: "full", password: PASSWORD })).status).toBe(409);

    const check = await b.engine!.check({ kind: "up", stacks: ["frontend"], mode: "dev" });
    expect(check.blocked).toBe(true);

    expect((await post(b.cookie, { action: "off", password: PASSWORD })).status).toBe(202);
    await settle(b);
    expect(b.rt.engine!.maintenanceState()).toBeNull();
  });

  it("escopo inválido é recusado com 400", async () => {
    const b = await setup();
    expect((await post(b.cookie, { action: "on", scope: "tudo", password: PASSWORD })).status).toBe(400);
  });

  it("sair sem estar em manutenção responde 409", async () => {
    const b = await setup();
    expect((await post(b.cookie, { action: "off", password: PASSWORD })).status).toBe(409);
  });
});
