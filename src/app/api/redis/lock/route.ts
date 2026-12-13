import { clearedElevationCookie, isSecureRequest } from "@/server/auth";
import { json, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute((request) => json({ ok: true }, 200, { "Set-Cookie": clearedElevationCookie(isSecureRequest(request)) }));
