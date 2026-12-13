import { isSecureRequest, sessionCookie, signSession } from "@/server/auth";
import { clientKey, fail, json, publicRoute, readJson } from "@/server/http";
import { adminSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = publicRoute(async (request, _context, rt) => {
  if (rt.auth.isConfigured()) return fail(409, "O administrador já foi criado");
  const body = await readJson(request, adminSchema);
  if ("response" in body) return body.response;
  const key = `setup:${clientKey(request)}`;
  const gate = rt.limiter.check(key);
  if (!gate.allowed) return json({ error: "Muitas tentativas.", retryAfterSec: gate.retryAfterSec }, 429, { "Retry-After": String(gate.retryAfterSec) });
  if (!rt.auth.verifySetupToken(body.data.token)) {
    rt.limiter.fail(key);
    return fail(403, "Token de setup inválido");
  }
  try {
    await rt.auth.setPassword(body.data.password);
  } catch (e) {
    return fail(400, (e as Error).message);
  }
  rt.auth.consumeSetupToken();
  rt.limiter.reset(key);
  const token = signSession(rt.auth.secret(), rt.auth.passwordVersion(), Date.now());
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(token, isSecureRequest(request)) });
});
