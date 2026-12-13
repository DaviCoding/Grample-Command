import { SESSION_COOKIE, isSecureRequest, sessionCookie, signSession } from "@/server/auth";
import { clientKey, fail, json, publicRoute, readJson } from "@/server/http";
import { passwordSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = publicRoute(async (request, _context, rt) => {
  const body = await readJson(request, passwordSchema);
  if ("response" in body) return body.response;
  if (!rt.auth.isConfigured()) return fail(409, "Configuração inicial pendente", { code: "setup_required" });
  const key = `login:${clientKey(request)}`;
  const gate = rt.limiter.check(key);
  if (!gate.allowed) {
    return json({ error: "Muitas tentativas. Tente novamente mais tarde.", retryAfterSec: gate.retryAfterSec }, 429, { "Retry-After": String(gate.retryAfterSec) });
  }
  if (!(await rt.auth.verify(body.data.password))) {
    rt.limiter.fail(key);
    return fail(401, "Senha incorreta");
  }
  rt.limiter.reset(key);
  const token = signSession(rt.auth.secret(), rt.auth.passwordVersion(), Date.now());
  return json({ ok: true, cookie: SESSION_COOKIE }, 200, { "Set-Cookie": sessionCookie(token, isSecureRequest(request)) });
});
