import { fail, protectedRoute } from "@/server/http";
import { sseResponse } from "@/server/events";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute((request, _context, rt) => {
  if (!rt.events) return fail(409, "O Command ainda não está configurado", { code: "not_configured" });
  const url = new URL(request.url);
  const lastEventId = Number(request.headers.get("last-event-id") ?? url.searchParams.get("lastEventId") ?? 0) || 0;
  return sseResponse(rt.events, { lastEventId, jobId: url.searchParams.get("jobId") ?? undefined, signal: request.signal });
});
