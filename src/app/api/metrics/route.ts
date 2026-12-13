import { isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const params = new URL(request.url).searchParams;
  const since = Number(params.get("since")) > 0 ? Number(params.get("since")) : undefined;
  const limit = Number(params.get("limit")) || 120;
  await engine.metrics.refresh();
  return json({ samples: engine.metrics.history({ since, limit }), error: engine.metrics.lastError, serverTime: Date.now() });
});
