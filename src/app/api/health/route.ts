import { isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const fresh = new URL(request.url).searchParams.get("fresh") === "1";
  return json(await engine.health({ fresh }));
});
