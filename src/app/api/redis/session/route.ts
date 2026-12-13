import { isResponse, json, needEngine, protectedRoute } from "@/server/http";
import { requireRedisUnlock } from "@/server/redis-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute((request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  if (!engine.redis) return json({ enabled: false, unlocked: false });
  const unlock = requireRedisUnlock(request, rt);
  return json({
    enabled: true,
    container: engine.redis.container,
    protectedPrefixes: engine.redis.protectedPrefixes,
    maxDeleteKeys: engine.redis.maxDeleteKeys,
    unlocked: !(unlock instanceof Response),
    expiresAt: unlock instanceof Response ? null : unlock.expiresAt,
  });
});
