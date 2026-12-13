import { isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  return json(await engine.doctor());
});
