import { clearedCookie, isSecureRequest } from "@/server/auth";
import { json, publicRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = publicRoute((request) => json({ ok: true }, 200, { "Set-Cookie": clearedCookie(isSecureRequest(request)) }));
