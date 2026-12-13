import { afterEach, describe, expect, it } from "vitest";
import { GET as health } from "../src/app/api/health/route";
import { GET as metrics } from "../src/app/api/metrics/route";
import { POST as redisDelete } from "../src/app/api/redis/delete/route";
import { GET as redisKey } from "../src/app/api/redis/key/route";
import { GET as redisKeys } from "../src/app/api/redis/keys/route";
import { POST as redisLock } from "../src/app/api/redis/lock/route";
import { GET as redisSession } from "../src/app/api/redis/session/route";
import { POST as redisUnlock } from "../src/app/api/redis/unlock/route";
import { GET as toolsList, POST as toolsAction } from "../src/app/api/tools/route";
import { ELEVATION_TTL_MS, REDIS_COOKIE, signElevation, verifyElevation } from "../src/server/auth";
import { setRuntime } from "../src/server/runtime";
import { fakeRedis } from "./fake-redis";
import { PASSWORD, body, boot, cookieFrom, request, waitFor } from "./server-helpers";

afterEach(() => setRuntime(null));
const none = undefined as never;

const DATA = () => ({
  "session:1": { type: "string", value: "segredo-da-sessao" },
  "session:2": { type: "string", value: "x" },
  "domain:a.com": { type: "hash", value: ["target", "10.0.0.1"] },
});

async function setup() {
  const fake = fakeRedis(DATA());
  const b = await boot({ exec: fake.exec, redis: { protectedPrefixes: ["domain:"] } });
  return { ...b, fake };
}

async function unlock(cookie: string, password = PASSWORD) {
  const res = await redisUnlock(request("/api/redis/unlock", { method: "POST", cookie, body: { password } }), none);
  return { res, elevation: cookieFrom(res) };
}
const both = (session: string, elevation: string) => `${session}; ${elevation}`;

describe("elevação (token)", () => {
  const secret = Buffer.from("segredo-de-teste-com-32-bytes-ok!");
  it("vale só para o escopo, expira e muda com a senha", () => {
    const t = signElevation(secret, "redis", "v1", 1000);
    expect(verifyElevation(secret, t, "redis", 1001, "v1")).not.toBeNull();
    expect(verifyElevation(secret, t, "outro", 1001, "v1")).toBeNull();
    expect(verifyElevation(secret, t, "redis", 1000 + ELEVATION_TTL_MS, "v1")).toBeNull();
    expect(verifyElevation(secret, t, "redis", 1001, "v2")).toBeNull();
    expect(verifyElevation(secret, t.slice(0, -2) + "xx", "redis", 1001, "v1")).toBeNull();
    expect(verifyElevation(Buffer.from("outra-chave-qualquer-32-bytes-aaaa"), t, "redis", 1001, "v1")).toBeNull();
  });
});

describe("Redis pela API", () => {
  it("exige sessão do administrador em todas as rotas", async () => {
    await setup();
    for (const [handler, path, method] of [
      [redisSession, "/api/redis/session", "GET"],
      [redisKeys, "/api/redis/keys", "GET"],
      [redisKey, "/api/redis/key?name=a", "GET"],
    ] as const) {
      expect((await handler(request(path, { method }), none)).status).toBe(401);
    }
    expect((await redisUnlock(request("/api/redis/unlock", { method: "POST", body: { password: PASSWORD } }), none)).status).toBe(401);
    expect((await redisDelete(request("/api/redis/delete", { method: "POST", body: { keys: ["a"], password: PASSWORD } }), none)).status).toBe(401);
  });

  it("bloqueado por padrão: ler exige a senha", async () => {
    const { cookie, fake } = await setup();
    expect(await body(await redisSession(request("/api/redis/session", { cookie }), none))).toMatchObject({ enabled: true, unlocked: false, protectedPrefixes: ["domain:"] });
    const keys = await redisKeys(request("/api/redis/keys", { cookie }), none);
    expect(keys.status).toBe(403);
    expect(await body(keys)).toMatchObject({ code: "redis_locked" });
    expect((await redisKey(request("/api/redis/key?name=session:1", { cookie }), none)).status).toBe(403);
    expect(fake.calls).toHaveLength(0);
  });

  it("senha errada não desbloqueia e é limitada por tentativas", async () => {
    const { cookie, fake } = await setup();
    for (let i = 0; i < 5; i++) expect((await unlock(cookie, "senha errada")).res.status).toBe(401);
    const blocked = await unlock(cookie, PASSWORD);
    expect(blocked.res.status).toBe(429);
    expect(fake.calls).toHaveLength(0);
  });

  it("senha certa libera leitura por cookie restrito às rotas do Redis", async () => {
    const { cookie } = await setup();
    const { res, elevation } = await unlock(cookie);
    expect(res.status).toBe(200);
    const header = res.headers.get("set-cookie")!;
    expect(header).toContain(`${REDIS_COOKIE}=`);
    expect(header).toMatch(/Path=\/api\/redis; HttpOnly; SameSite=Strict/);
    const c = both(cookie, elevation);

    expect(await body(await redisSession(request("/api/redis/session", { cookie: c }), none))).toMatchObject({ unlocked: true });
    const list = await body<{ keys: { key: string }[] }>(await redisKeys(request("/api/redis/keys?pattern=session:*", { cookie: c }), none));
    expect(list.keys.map((k) => k.key).sort()).toEqual(["session:1", "session:2"]);
    const one = await body(await redisKey(request("/api/redis/key?name=session:1", { cookie: c }), none));
    expect(one).toMatchObject({ type: "string", value: "segredo-da-sessao", protected: false });
    expect((await redisKey(request("/api/redis/key?name=nao-existe", { cookie: c }), none)).status).toBe(404);
  });

  it("o cookie de sessão sozinho ou um token forjado não servem", async () => {
    const { cookie, rt } = await setup();
    const forged = signElevation(Buffer.from("x".repeat(32)), "redis", rt.auth.passwordVersion(), Date.now());
    expect((await redisKeys(request("/api/redis/keys", { cookie: both(cookie, `${REDIS_COOKIE}=${forged}`) }), none)).status).toBe(403);
    // o próprio cookie de sessão não é aceito como elevação
    const sessionToken = cookie.split("=")[1]!;
    expect((await redisKeys(request("/api/redis/keys", { cookie: both(cookie, `${REDIS_COOKIE}=${sessionToken}`) }), none)).status).toBe(403);
  });

  it("trocar a senha derruba o desbloqueio", async () => {
    const { cookie, rt } = await setup();
    const { elevation } = await unlock(cookie);
    await rt.auth.setPassword("outra senha bem forte 2");
    const { signSession } = await import("../src/server/auth");
    const newSession = `command_session=${encodeURIComponent(signSession(rt.auth.secret(), rt.auth.passwordVersion(), Date.now()))}`;
    expect((await redisKeys(request("/api/redis/keys", { cookie: both(newSession, elevation) }), none)).status).toBe(403);
  });

  it("apagar exige desbloqueio E a senha de novo", async () => {
    const { cookie, fake } = await setup();
    const del = (c: string, password: string, keys = ["session:1"]) => redisDelete(request("/api/redis/delete", { method: "POST", cookie: c, body: { keys, password } }), none);
    expect((await del(cookie, PASSWORD)).status).toBe(403); // bloqueado
    const { elevation } = await unlock(cookie);
    const c = both(cookie, elevation);
    expect((await del(c, "errada")).status).toBe(401);
    expect(fake.store.has("session:1")).toBe(true);
    const ok = await del(c, PASSWORD, ["session:1", "session:2"]);
    expect(await body(ok)).toEqual({ requested: 2, deleted: 2 });
    expect([...fake.store.keys()]).toEqual(["domain:a.com"]);
  });

  it("chave protegida: recusa tudo e nada é apagado", async () => {
    const { cookie, fake } = await setup();
    const { elevation } = await unlock(cookie);
    const res = await redisDelete(request("/api/redis/delete", { method: "POST", cookie: both(cookie, elevation), body: { keys: ["session:1", "domain:a.com"], password: PASSWORD } }), none);
    expect(res.status).toBe(403);
    expect(await body(res)).toMatchObject({ code: "redis_protected" });
    expect(fake.store.size).toBe(3);
  });

  it("exige JSON e Origin nas rotas que alteram estado", async () => {
    const { cookie } = await setup();
    const noOrigin = await redisUnlock(request("/api/redis/unlock", { method: "POST", cookie, body: { password: PASSWORD }, headers: { origin: "http://evil.example" } }), none);
    expect(noOrigin.status).toBe(403);
    const notJson = await redisUnlock(request("/api/redis/unlock", { method: "POST", cookie, rawBody: "password=x", contentType: "text/plain" }), none);
    expect(notJson.status).toBe(415);
  });

  it("bloquear limpa o cookie", async () => {
    const { cookie } = await setup();
    const res = await redisLock(request("/api/redis/lock", { method: "POST", cookie, body: {} }), none);
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });

  it("auditoria registra ações e nunca os valores lidos", async () => {
    const { cookie, rt } = await setup();
    const { elevation } = await unlock(cookie);
    const c = both(cookie, elevation);
    await redisKey(request("/api/redis/key?name=session:1", { cookie: c }), none);
    await redisDelete(request("/api/redis/delete", { method: "POST", cookie: c, body: { keys: ["session:2"], password: PASSWORD } }), none);
    const audit = rt.engine!.store.listAudit(20);
    const events = audit.map((a) => a.event);
    expect(events).toEqual(expect.arrayContaining(["redis.unlock", "redis.read", "redis.delete"]));
    expect(JSON.stringify(audit)).not.toContain("segredo-da-sessao");
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
  });

  it("falha do Redis vira 502 com a causa", async () => {
    const fake = fakeRedis(DATA(), { fail: "Error: No such container: grample-redis" });
    const { cookie } = await boot({ exec: fake.exec });
    const { elevation } = await unlock(cookie);
    const res = await redisKeys(request("/api/redis/keys", { cookie: both(cookie, elevation) }), none);
    expect(res.status).toBe(502);
    expect((await body<{ error: string }>(res)).error).toContain("No such container");
  });

  it("redis.enabled=false desliga o acesso", async () => {
    const { cookie } = await boot({ exec: fakeRedis({}).exec, redis: { enabled: false } });
    expect(await body(await redisSession(request("/api/redis/session", { cookie }), none))).toEqual({ enabled: false, unlocked: false });
    expect((await unlock(cookie)).res.status).toBe(409);
  });
});

describe("métricas, saúde e ferramentas pela API", () => {
  it("exigem sessão", async () => {
    await setup();
    expect((await metrics(request("/api/metrics"), none)).status).toBe(401);
    expect((await health(request("/api/health"), none)).status).toBe(401);
    expect((await toolsList(request("/api/tools"), none)).status).toBe(401);
  });

  it("métricas devolvem a amostra coletada", async () => {
    const stats = JSON.stringify({ Name: "grample-redis", CPUPerc: "2.0%", MemUsage: "5MiB / 1GiB", MemPerc: "0.5%", NetIO: "0B / 0B", BlockIO: "0B / 0B", PIDs: "4" });
    const { cookie } = await boot({ exec: async () => ({ code: 0, stdout: stats, stderr: "", timedOut: false, durationMs: 1 }) });
    const first = await body<{ samples: { ts: number; containers: Record<string, unknown> }[] }>(await metrics(request("/api/metrics", { cookie }), none));
    expect(first.samples).toHaveLength(1);
    expect(Object.keys(first.samples[0]!.containers)).toEqual(["grample-redis"]);
  });

  it("saúde devolve relatório com Docker e stacks", async () => {
    const { cookie, docker } = await boot({ exec: async () => ({ code: 0, stdout: "[]", stderr: "", timedOut: false, durationMs: 1 }) });
    docker.up("grample-redis");
    const report = await body<{ status: string; checks: { id: string }[] }>(await health(request("/api/health?fresh=1", { cookie }), none));
    expect(["ok", "warn", "bad"]).toContain(report.status);
    expect(report.checks.map((c) => c.id)).toEqual(expect.arrayContaining(["docker", "stack:infra", "disk"]));
  });

  it("ferramentas: lista, rejeita id desconhecido e responde 202 ao iniciar", async () => {
    const { cookie, docker } = await boot({});
    docker.upIn("dev", "grample-postgres", "grample-pgbouncer", "grample-redis");
    const cfg = { ok: true as const, config: { services: { pgadmin: { profiles: ["admin"], container_name: "grample-pgadmin", ports: [{ host_ip: "127.0.0.1", published: "5050" }] } } } as never };
    docker.configs.set("grample-infra:dev", cfg);
    docker.handler = (_t, args) => {
      if (args.includes("up")) docker.up("grample-pgadmin");
    };
    const list = await body<{ tools: { id: string; state: string; url: string }[] }>(await toolsList(request("/api/tools", { cookie }), none));
    expect(list.tools[0]).toMatchObject({ id: "pgadmin", state: "stopped", url: "http://127.0.0.1:5050" });
    expect((await toolsAction(request("/api/tools", { method: "POST", cookie, body: { id: "nada", action: "start" } }), none)).status).toBe(404);
    expect((await toolsAction(request("/api/tools", { method: "POST", cookie, body: { id: "pgadmin", action: "start" } }), none)).status).toBe(202);
    await waitFor(async () => (await body<{ tools: { state: string }[] }>(await toolsList(request("/api/tools", { cookie }), none))).tools[0]!.state, (s) => s === "running");
  });
});
