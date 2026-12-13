import { RedisError } from "@/engine/redis/redis";
import { clientKey, fail, isResponse, json, protectedRoute, readJson } from "@/server/http";
import { needRedis, requireRedisUnlock } from "@/server/redis-access";
import { redisDeleteSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute(async (request, _context, rt) => {
  const redis = needRedis(rt);
  if (isResponse(redis)) return redis;
  const locked = requireRedisUnlock(request, rt);
  if (locked instanceof Response) return locked;
  const body = await readJson(request, redisDeleteSchema);
  if ("response" in body) return body.response;
  // Apagar pede a senha de novo, mesmo com o acesso já desbloqueado.
  const key = `redis-delete:${clientKey(request)}`;
  const gate = rt.limiter.check(key);
  if (!gate.allowed) {
    return json({ error: "Muitas tentativas. Tente novamente mais tarde.", retryAfterSec: gate.retryAfterSec }, 429, { "Retry-After": String(gate.retryAfterSec) });
  }
  if (!(await rt.auth.verify(body.data.password))) {
    rt.limiter.fail(key);
    rt.engine?.store.audit({ ts: Date.now(), actor: "web", event: "redis.delete.denied", detail: { count: body.data.keys.length } });
    return fail(401, "Senha incorreta");
  }
  rt.limiter.reset(key);
  try {
    const result = await redis.delete(body.data.keys);
    rt.engine?.store.audit({ ts: Date.now(), actor: "web", event: "redis.delete", detail: { keys: body.data.keys, ...result } });
    return json(result);
  } catch (e) {
    if (e instanceof RedisError) {
      rt.engine?.store.audit({ ts: Date.now(), actor: "web", event: "redis.delete.refused", detail: { reason: e.message, count: body.data.keys.length } });
      return fail(e.code === "protected" ? 403 : e.code === "invalid" ? 400 : 502, e.message, { code: e.code === "protected" ? "redis_protected" : undefined });
    }
    throw e;
  }
});
