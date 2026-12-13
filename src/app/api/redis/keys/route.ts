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
  const params = new URL(request.url).searchParams;
  try {
    const result = await redis.scan({ pattern: params.get("pattern") ?? "*", cursor: params.get("cursor") ?? "0", limit: Number(params.get("limit")) || 100 });
    rt.engine?.store.audit({ ts: Date.now(), actor: "web", event: "redis.scan", detail: { pattern: params.get("pattern") ?? "*", returned: result.keys.length } });
    return json({ ...result, protectedPrefixes: redis.protectedPrefixes });
  } catch (e) {
    if (e instanceof RedisError) return fail(e.code === "invalid" ? 400 : 502, e.message);
    throw e;
  }
});
