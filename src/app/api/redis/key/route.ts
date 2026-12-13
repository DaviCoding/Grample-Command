import { RedisError } from "@/engine/redis/redis";
import { fail, isResponse, json, protectedRoute } from "@/server/http";
import { needRedis, requireRedisUnlock } from "@/server/redis-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (request, _context, rt) => {
  const redis = needRedis(rt);
  if (isResponse(redis)) return redis;
  const locked = requireRedisUnlock(request, rt);
  if (locked instanceof Response) return locked;
  const name = new URL(request.url).searchParams.get("name");
  if (!name) return fail(400, "Informe o nome da chave");
  try {
    const value = await redis.get(name);
    // O valor nunca vai para a auditoria: só o nome e o tipo.
    rt.engine?.store.audit({ ts: Date.now(), actor: "web", event: "redis.read", detail: { key: name, type: value?.type ?? "none" } });
    if (!value) return fail(404, "Chave não encontrada (pode ter expirado)");
    return json({ ...value, protected: redis.isProtected(name) });
  } catch (e) {
    if (e instanceof RedisError) return fail(e.code === "invalid" ? 400 : 502, e.message);
    throw e;
  }
});
