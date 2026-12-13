import { describe, expect, it } from "vitest";
import { RedisAdmin, RedisError } from "../src/engine/redis/redis";
import { fakeRedis, type FakeEntry } from "./fake-redis";

const data = () => ({
  "session:1": { type: "string", value: '{"user":1}', ttl: 60000 },
  "session:2": { type: "string", value: "x" },
  "domain:a.com": { type: "hash", value: ["target", "10.0.0.1", "ssl", "on"] },
  "queue:jobs": { type: "list", value: ["a", "b", "c"] },
});

function admin(entries: Record<string, FakeEntry> = data(), extra: Partial<ConstructorParameters<typeof RedisAdmin>[0]> = {}, fake = {}) {
  const f = fakeRedis(entries, fake);
  return { f, redis: new RedisAdmin({ exec: f.exec, container: "grample-redis", db: 0, protectedPrefixes: ["domain:"], maxDeleteKeys: 3, ...extra }) };
}

describe("RedisAdmin", () => {
  it("lista chaves por padrão com tipo e ttl", async () => {
    const { redis } = admin();
    const res = await redis.scan({ pattern: "session:*" });
    expect(res.keys.map((k) => k.key).sort()).toEqual(["session:1", "session:2"]);
    expect(res.keys.find((k) => k.key === "session:1")).toMatchObject({ type: "string", ttlMs: 60000 });
    expect(res.done).toBe(true);
    expect(res.dbSize).toBe(4);
  });

  it("resultado vazio vira lista vazia (cjson devolve {})", async () => {
    const { redis } = admin();
    expect((await redis.scan({ pattern: "nada:*" })).keys).toEqual([]);
  });

  it("pagina com cursor até juntar o limite pedido", async () => {
    const { redis, f } = admin(data(), {}, { pageSize: 1 });
    const first = await redis.scan({ pattern: "*", limit: 2 });
    expect(first.keys).toHaveLength(2);
    expect(first.done).toBe(false);
    const second = await redis.scan({ pattern: "*", limit: 5, cursor: first.cursor });
    expect(second.keys).toHaveLength(2);
    expect(second.done).toBe(true);
    expect(f.calls.length).toBeGreaterThan(3);
  });

  it("rejeita cursor e padrão inválidos sem chamar o Docker", async () => {
    const { redis, f } = admin();
    await expect(redis.scan({ cursor: "1; rm" })).rejects.toThrow(RedisError);
    await expect(redis.scan({ pattern: "x".repeat(300) })).rejects.toThrow(/longo/);
    expect(f.calls).toHaveLength(0);
  });

  it("lê string, lista e hash; chave inexistente devolve null", async () => {
    const { redis } = admin();
    expect(await redis.get("session:1")).toMatchObject({ type: "string", value: '{"user":1}', truncated: false });
    expect(await redis.get("queue:jobs")).toMatchObject({ type: "list", size: 3, value: ["a", "b", "c"] });
    expect(await redis.get("domain:a.com")).toMatchObject({ type: "hash", size: 2 });
    expect(await redis.get("nao-existe")).toBeNull();
  });

  it("trunca strings grandes", async () => {
    const { redis } = admin({ big: { type: "string", value: "a".repeat(20000) } });
    const v = await redis.get("big");
    expect(v?.truncated).toBe(true);
    expect((v?.value as string).length).toBe(8192);
  });

  it("apaga só as chaves pedidas com UNLINK", async () => {
    const { redis, f } = admin();
    expect(await redis.delete(["session:1", "session:2", "session:1"])).toEqual({ requested: 2, deleted: 2 });
    expect([...f.store.keys()].sort()).toEqual(["domain:a.com", "queue:jobs"]);
  });

  it("não apaga nada se uma das chaves estiver protegida", async () => {
    const { redis, f } = admin();
    await expect(redis.delete(["session:1", "domain:a.com"])).rejects.toMatchObject({ code: "protected" });
    expect(f.store.size).toBe(4);
    expect(f.calls).toHaveLength(0);
  });

  it("respeita o máximo por operação e rejeita lista vazia", async () => {
    const { redis } = admin();
    await expect(redis.delete(["a", "b", "c", "d"])).rejects.toMatchObject({ code: "invalid" });
    await expect(redis.delete([])).rejects.toMatchObject({ code: "invalid" });
  });

  it("nada digitado chega ao shell: tudo vai como parâmetro posicional", async () => {
    const { redis, f } = admin();
    const evil = "x'; rm -rf / #$(id)";
    await redis.get(evil).catch(() => undefined);
    const call = f.calls[0]!;
    expect(call.cmd).toBe("docker");
    const script = call.args[4]!;
    expect(script).not.toContain(evil);
    expect(call.args).toContain(evil);
    // a senha vem do ambiente do container (REDISCLI_AUTH), nunca como argumento -a
    expect(call.args).not.toContain("-a");
    expect(script).not.toMatch(/\s-a\s/);
    expect(script).toContain("REDISCLI_AUTH");
  });

  it("interpreta INFO", async () => {
    const { redis } = admin();
    expect(await redis.info()).toMatchObject({ version: "7.4.0", usedMemory: 1048576, maxMemory: 0, connectedClients: 3, rdbLastBgsaveOk: true, keys: 2 });
  });

  it("falha do docker vira erro 'unavailable' com o motivo", async () => {
    const { redis } = admin(data(), {}, { fail: "Error: No such container: grample-redis" });
    await expect(redis.scan()).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("No such container") });
  });
});
