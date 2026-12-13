import { isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute((_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  return json({ watches: engine.supervisor.keys().map((key) => ({ key, logs: engine.supervisor.logs(key, 50) })) });
});
