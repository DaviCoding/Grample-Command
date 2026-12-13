import { REDIS_COOKIE, elevationCookie, isSecureRequest, signElevation } from "@/server/auth";
import { clientKey, fail, isResponse, json, protectedRoute, readJson } from "@/server/http";
import { needRedis, REDIS_SCOPE } from "@/server/redis-access";
import { passwordSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute(async (request, _context, rt) => {
  const redis = needRedis(rt);
  if (isResponse(redis)) return redis;
  const body = await readJson(request, passwordSchema);
  if ("response" in body) return body.response;
  const key = `redis-unlock:${clientKey(request)}`;
  const gate = rt.limiter.check(key);
  if (!gate.allowed) {
    return json({ error: "Muitas tentativas. Tente novamente mais tarde.", retryAfterSec: gate.retryAfterSec }, 429, { "Retry-After": String(gate.retryAfterSec) });
  }
  if (!(await rt.auth.verify(body.data.password))) {
    rt.limiter.fail(key);
    rt.engine?.store.audit({ ts: Date.now(), actor: "web", event: "redis.unlock.denied", detail: {} });
    return fail(401, "Senha incorreta");
  }
  rt.limiter.reset(key);
  const now = Date.now();
  const token = signElevation(rt.auth.secret(), REDIS_SCOPE, rt.auth.passwordVersion(), now);
  rt.engine?.store.audit({ ts: now, actor: "web", event: "redis.unlock", detail: {} });
  return json({ ok: true, cookie: REDIS_COOKIE }, 200, { "Set-Cookie": elevationCookie(token, isSecureRequest(request)) });
});
