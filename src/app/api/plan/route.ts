import { fail, isResponse, json, needEngine, protectedRoute, readJson } from "@/server/http";
import { PlanError } from "@/engine/plan/planner";
import { actionSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute(async (request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const body = await readJson(request, actionSchema);
  if ("response" in body) return body.response;
  try {
    const { plan, findings, blocked } = await engine.check(body.data);
    return json({ plan, findings, blocked });
  } catch (e) {
    if (e instanceof PlanError) return fail(400, e.message);
    throw e;
  }
});
