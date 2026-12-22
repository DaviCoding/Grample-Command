import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { POST as login } from "../src/app/api/auth/login/route";
import { POST as logout } from "../src/app/api/auth/logout/route";
import { GET as session } from "../src/app/api/auth/session/route";
import { GET as backupSets } from "../src/app/api/backup/sets/route";
import { POST as backupPrune } from "../src/app/api/backup/prune/route";
import { POST as backupRun } from "../src/app/api/backup/run/route";
import { GET as backupStatus } from "../src/app/api/backup/status/route";
import { GET as doctor } from "../src/app/api/doctor/route";
import { GET as events } from "../src/app/api/events/route";
import { GET as jobById } from "../src/app/api/jobs/[id]/route";
import { GET as jobsList, POST as jobsStart } from "../src/app/api/jobs/route";
import { POST as plan } from "../src/app/api/plan/route";
import { POST as setupAdmin } from "../src/app/api/setup/admin/route";
import { POST as setupConfig } from "../src/app/api/setup/config/route";
import { POST as setupDiscover } from "../src/app/api/setup/discover/route";
import { POST as setupNetwork } from "../src/app/api/setup/network/route";
import { GET as setupReport } from "../src/app/api/setup/report/route";
import { GET as status } from "../src/app/api/status/route";
import { GET as watches } from "../src/app/api/watches/route";
import { setRuntime } from "../src/server/runtime";
import { PASSWORD, body, boot, cookieFrom, request, seedRoot, waitFor } from "./server-helpers";

afterEach(() => setRuntime(null));
const none = undefined as never;

describe("configuração inicial e login", () => {
  it("fluxo de setup: token, senha forte, sessão e bloqueio de repetição", async () => {
    const b = await boot({ admin: false });
    expect(await body(await session(request("/api/auth/session"), none))).toMatchObject({ setupRequired: true, authenticated: false });
    expect((await status(request("/api/status"), none)).status).toBe(409);

    const token = b.rt.auth.ensureSetupToken()!;
    const wrong = await setupAdmin(request("/api/setup/admin", { method: "POST", body: { token: "errado", password: PASSWORD } }), none);
    expect(wrong.status).toBe(403);
    const weak = await setupAdmin(request("/api/setup/admin", { method: "POST", body: { token, password: "curta" } }), none);
    expect(weak.status).toBe(400);
    expect(existsSync(b.rt.home.setupTokenFile)).toBe(true);

    const ok = await setupAdmin(request("/api/setup/admin", { method: "POST", body: { token, password: PASSWORD } }), none);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/HttpOnly.*SameSite=Strict/);
    expect(existsSync(b.rt.home.setupTokenFile)).toBe(false);
    const again = await setupAdmin(request("/api/setup/admin", { method: "POST", body: { token, password: PASSWORD } }), none);
    expect(again.status).toBe(409);

    const cookie = cookieFrom(ok);
    expect(await body(await session(request("/api/auth/session", { cookie }), none))).toMatchObject({ setupRequired: false, authenticated: true });
  });

  it("limita tentativas de token de setup", async () => {
    const b = await boot({ admin: false });
    b.rt.auth.ensureSetupToken();
    const attempt = () => setupAdmin(request("/api/setup/admin", { method: "POST", body: { token: "x", password: PASSWORD }, headers: { "x-forwarded-for": "9.9.9.9" } }), none);
    for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(403);
    const blocked = await attempt();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
  });

  it("login com senha errada, certa e bloqueio por excesso de tentativas", async () => {
    await boot();
    const attempt = (password: string, ip = "1.1.1.1") => login(request("/api/auth/login", { method: "POST", body: { password }, headers: { "x-forwarded-for": ip } }), none);
    expect((await attempt("senha errada")).status).toBe(401);
    const ok = await attempt(PASSWORD);
    expect(ok.status).toBe(200);
    expect(cookieFrom(ok)).toMatch(/^command_session=/);
    for (let i = 0; i < 5; i++) await attempt("errada", "2.2.2.2");
    expect((await attempt(PASSWORD, "2.2.2.2")).status).toBe(429);
    expect((await attempt(PASSWORD, "3.3.3.3")).status).toBe(200);
  });

  it("logout limpa o cookie e login sem configuração responde 409", async () => {
    await boot();
    const res = await logout(request("/api/auth/logout", { method: "POST" }), none);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    setRuntime(null);
    await boot({ admin: false });
    expect((await login(request("/api/auth/login", { method: "POST", body: { password: "qualquer" } }), none)).status).toBe(409);
  });
});

describe("proteção das rotas", () => {
  it("exige sessão válida", async () => {
    await boot();
    expect((await status(request("/api/status"), none)).status).toBe(401);
    expect((await status(request("/api/status", { cookie: "command_session=forjado.assinatura" }), none)).status).toBe(401);
  });

  it("rejeita origem diferente, tipo de conteúdo errado e corpo inválido em requisições que alteram estado", async () => {
    const b = await boot();
    const evil = await plan(request("/api/plan", { method: "POST", cookie: b.cookie, body: { kind: "up", stacks: ["infra"], mode: "dev" }, headers: { origin: "http://evil.com" } }), none);
    expect(evil.status).toBe(403);
    const wrongType = await plan(request("/api/plan", { method: "POST", cookie: b.cookie, rawBody: "kind=up", contentType: "text/plain" }), none);
    expect(wrongType.status).toBe(415);
    const bad = await plan(request("/api/plan", { method: "POST", cookie: b.cookie, body: { kind: "explode", stacks: [], mode: "x" } }), none);
    expect(bad.status).toBe(400);
    expect((await body<{ issues: string[] }>(bad)).issues.length).toBeGreaterThan(0);
    const broken = await plan(request("/api/plan", { method: "POST", cookie: b.cookie, rawBody: "{nao-json" }), none);
    expect(broken.status).toBe(400);
  });

  it("uma sessão antiga deixa de valer depois de trocar a senha", async () => {
    const b = await boot();
    expect((await status(request("/api/status", { cookie: b.cookie }), none)).status).toBe(200);
    await b.rt.auth.setPassword("outra senha bem forte 2");
    expect((await status(request("/api/status", { cookie: b.cookie }), none)).status).toBe(401);
  });
});

describe("status, plano e execução", () => {
  it("lista as stacks com estado, perfil e watches", async () => {
    const b = await boot();
    b.docker.up("grample-postgres", "grample-pgbouncer", "grample-redis");
    const res = await body<{ profile: { id: string }; stacks: { id: string; state: { status: string } | null }[]; watches: string[] }>(await status(request("/api/status", { cookie: b.cookie }), none));
    expect(res.profile.id).toBe("windows-dev");
    expect(res.stacks.map((s) => s.id)).toEqual(["infra", "backend", "edge", "gl", "frontend", "monitoring", "docs"]);
    expect(res.stacks.find((s) => s.id === "infra")!.state!.status).toBe("up");
    expect(res.watches).toEqual([]);
  });

  it("doctor e plan", async () => {
    const b = await boot();
    const d = await body<{ profile: { id: string }; findings: unknown[] }>(await doctor(request("/api/doctor", { cookie: b.cookie }), none));
    expect(d.profile.id).toBe("windows-dev");
    const p = await body<{ plan: { targets: string[] }; blocked: boolean }>(await plan(request("/api/plan", { method: "POST", cookie: b.cookie, body: { kind: "up", stacks: ["backend"], mode: "dev", withDeps: true } }), none));
    expect(p.plan.targets).toEqual(["infra", "backend"]);
    const unknown = await plan(request("/api/plan", { method: "POST", cookie: b.cookie, body: { kind: "up", stacks: ["nada"], mode: "dev" } }), none);
    expect(unknown.status).toBe(400);
  });

  it("inicia um job, acompanha até concluir e lista o histórico", async () => {
    const b = await boot();
    b.docker.handler = (target, args) => {
      if (args[0] === "up") for (const n of ["grample-postgres", "grample-pgbouncer", "grample-redis"]) b.docker.upIn("dev", n);
    };
    const start = await jobsStart(request("/api/jobs", { method: "POST", cookie: b.cookie, body: { kind: "up", stacks: ["infra"], mode: "dev" } }), none);
    expect(start.status).toBe(202);
    const { jobId } = await body<{ jobId: string }>(start);
    const job = await waitFor(async () => body<{ status: string; steps: { status: string }[] }>(await jobById(request(`/api/jobs/${jobId}`, { cookie: b.cookie }), { params: Promise.resolve({ id: jobId }) })), (j) => ["ok", "failed", "blocked"].includes(j.status));
    expect(job.status).toBe("ok");
    expect(job.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
    const list = await body<{ jobs: { id: string }[] }>(await jobsList(request("/api/jobs?limit=5", { cookie: b.cookie }), none));
    expect(list.jobs[0]!.id).toBe(jobId);
    expect((await jobById(request("/api/jobs/inexistente", { cookie: b.cookie }), { params: Promise.resolve({ id: "inexistente" }) })).status).toBe(404);
  });

  it("registra como bloqueado um job que as verificações recusam", async () => {
    const b = await boot({ role: "server" });
    const start = await jobsStart(request("/api/jobs", { method: "POST", cookie: b.cookie, body: { kind: "up", stacks: ["infra"], mode: "dev" } }), none);
    const { jobId } = await body<{ jobId: string }>(start);
    const job = await waitFor(async () => body<{ status: string }>(await jobById(request(`/api/jobs/${jobId}`, { cookie: b.cookie }), { params: Promise.resolve({ id: jobId }) })), (j) => ["ok", "failed", "blocked"].includes(j.status));
    expect(job.status).toBe("blocked");
    expect(b.docker.calls).toEqual([]);
  });

  it("um job recém-criado responde como pendente antes de ser gravado", async () => {
    const b = await boot();
    b.rt.pendingJobs.add("recente");
    const res = await jobById(request("/api/jobs/recente", { cookie: b.cookie }), { params: Promise.resolve({ id: "recente" }) });
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ id: "recente", status: "pending", steps: [] });
  });

  it("recusa job com stack desconhecida", async () => {
    const b = await boot();
    expect((await jobsStart(request("/api/jobs", { method: "POST", cookie: b.cookie, body: { kind: "up", stacks: ["nada"], mode: "dev" } }), none)).status).toBe(400);
  });

  it("transmite eventos do job por SSE", async () => {
    const b = await boot();
    b.docker.handler = (_t, args) => {
      if (args[0] === "up") for (const n of ["grample-postgres", "grample-pgbouncer", "grample-redis"]) b.docker.upIn("dev", n);
    };
    const ac = new AbortController();
    const sse = await events(request("/api/events", { cookie: b.cookie, signal: ac.signal }), none);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    await jobsStart(request("/api/jobs", { method: "POST", cookie: b.cookie, body: { kind: "up", stacks: ["infra"], mode: "dev" } }), none);
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 3000;
    while (!text.includes('"type":"job.finished"') && Date.now() < deadline) {
      const next = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 100))]);
      if (next && !next.done) text += decoder.decode(next.value);
    }
    ac.abort();
    await reader.cancel().catch(() => undefined);
    expect(text).toContain('"type":"job.started"');
    expect(text).toContain('"type":"step.finished"');
    expect(text).toContain('"type":"job.finished"');
  });

  it("sem configuração do motor as rotas respondem 409 e a sessão informa o motivo", async () => {
    const b = await boot({ engine: false });
    const res = await status(request("/api/status", { cookie: b.cookie }), none);
    expect(res.status).toBe(409);
    expect(await body(res)).toMatchObject({ code: "not_configured" });
    expect(await body(await session(request("/api/auth/session", { cookie: b.cookie }), none))).toMatchObject({ engineReady: false, authenticated: true });
    expect((await events(request("/api/events", { cookie: b.cookie }), none)).status).toBe(409);
    expect((await watches(request("/api/watches", { cookie: b.cookie }), none)).status).toBe(409);
  });

  it("lista watches supervisionados", async () => {
    const b = await boot();
    expect(await body(await watches(request("/api/watches", { cookie: b.cookie }), none))).toEqual({ watches: [] });
  });
});

describe("assistente de setup", () => {
  it("relatório do ambiente", async () => {
    const b = await boot({ engine: false });
    const rep = await body<{ admin: boolean; docker: { daemon: boolean }; network: { exists: boolean }; stacks: { id: string }[]; backup: { bucket: string } }>(await setupReport(request("/api/setup/report", { cookie: b.cookie }), none));
    expect(rep.admin).toBe(true);
    expect(rep.docker.daemon).toBe(true);
    expect(rep.network.exists).toBe(true);
    expect(rep.stacks).toHaveLength(7);
    expect(rep.backup.bucket).toBe("database-backups");
  });

  it("descobre pastas, grava a configuração e recarrega o motor", async () => {
    const b = await boot({ engine: false });
    const root = seedRoot({ "grample-infra/infra": ["compose.base.yml"], "Sandbox/backend": ["compose.base.yml"], "grample-frontend": ["docker-compose.yml"] });
    const found = await body<{ candidates: Record<string, { dir: string; layout: string }[]> }>(await setupDiscover(request("/api/setup/discover", { method: "POST", cookie: b.cookie, body: { root } }), none));
    expect(found.candidates.infra![0]).toMatchObject({ dir: "grample-infra/infra", layout: "v2" });
    expect(found.candidates.backend![0]).toMatchObject({ dir: "Sandbox/backend", layout: "v2" });
    expect(found.candidates.frontend![0]).toMatchObject({ dir: "grample-frontend", layout: "legacy" });

    const missing = await setupDiscover(request("/api/setup/discover", { method: "POST", cookie: b.cookie, body: { root: path.join(root, "nao-existe") } }), none);
    expect(missing.status).toBe(400);

    const saved = await setupConfig(request("/api/setup/config", { method: "POST", cookie: b.cookie, body: { root, role: "dev", dirs: { backend: "Sandbox/backend" } } }), none);
    expect(saved.status).toBe(200);
    expect(await body(saved)).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(b.rt.home.configFile, "utf8"))).toMatchObject({ role: "dev", dirs: { backend: "Sandbox/backend" } });
    const bad = await setupConfig(request("/api/setup/config", { method: "POST", cookie: b.cookie, body: { root: path.join(root, "nao-existe"), role: "dev" } }), none);
    expect(bad.status).toBe(400);
  });

  it("cria a rede compartilhada e informa falhas", async () => {
    const b = await boot();
    b.docker.networks.clear();
    const ok = await setupNetwork(request("/api/setup/network", { method: "POST", cookie: b.cookie }), none);
    expect(ok.status).toBe(200);
    expect(b.docker.networks.has("grample_net")).toBe(true);
    b.docker.networks.clear();
    b.docker.networkCreateError = "permission denied";
    const failed = await setupNetwork(request("/api/setup/network", { method: "POST", cookie: b.cookie }), none);
    expect(failed.status).toBe(502);
    expect(await body(failed)).toMatchObject({ error: "permission denied" });
  });
});

describe("backup pela API", () => {
  it("sem credenciais as rotas de operação respondem 409", async () => {
    const b = await boot();
    for (const res of [
      await backupSets(request("/api/backup/sets", { cookie: b.cookie }), none),
      await backupRun(request("/api/backup/run", { method: "POST", cookie: b.cookie }), none),
      await backupPrune(request("/api/backup/prune", { method: "POST", cookie: b.cookie, body: {} }), none),
    ]) {
      expect(res.status).toBe(409);
    }
    expect(await body(await backupStatus(request("/api/backup/status", { cookie: b.cookie }), none))).toMatchObject({ credentials: false, scheduler: false, lastSuccess: null });
  });

  it("com backup configurado: status, execução assíncrona, listagem e poda", async () => {
    const b = await boot({ backup: true });
    const st = await body<{ enabled: boolean; schedule: { time: string }; retention: { daily: number }; scheduler: boolean }>(await backupStatus(request("/api/backup/status", { cookie: b.cookie }), none));
    expect(st).toMatchObject({ enabled: true, schedule: { time: "03:00" }, retention: { daily: 7 } });
    const run = await backupRun(request("/api/backup/run", { method: "POST", cookie: b.cookie }), none);
    expect(run.status).toBe(202);
    await waitFor(() => b.rt.backup.last, (v) => v !== null);
    expect(b.rt.backup.last!.status).toBe("failed");
    expect(b.rt.backup.running).toBe(false);
    expect(await body(await backupSets(request("/api/backup/sets", { cookie: b.cookie }), none))).toEqual({ sets: [] });
    expect(await body(await backupPrune(request("/api/backup/prune", { method: "POST", cookie: b.cookie, body: { dryRun: true } }), none))).toEqual({ dryRun: true, kept: 0, removed: [] });
  });
});
