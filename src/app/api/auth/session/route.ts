import { SESSION_COOKIE, parseCookies, verifySession } from "@/server/auth";
import { json, publicRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = publicRoute((request, _context, rt) => {
  const configured = rt.auth.isConfigured();
  const token = parseCookies(request.headers.get("cookie"))[SESSION_COOKIE];
  const authenticated = configured && Boolean(token) && verifySession(rt.auth.secret(), token!, Date.now(), rt.auth.passwordVersion()) !== null;
  return json({ setupRequired: !configured, authenticated, engineReady: rt.engine !== null, configError: authenticated ? rt.configError : null });
});
