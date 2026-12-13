import { PlanError, resolveTargets } from "@/engine/plan/planner";
import { fail, isResponse, json, needEngine, protectedRoute, readJson } from "@/server/http";
import { actionSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute((request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const limit = Math.min(100, Math.max(1, Number(new URL(request.url).searchParams.get("limit") ?? 20) || 20));
  return json({ jobs: engine.store.listJobs(limit) });
});

export const POST = protectedRoute(async (request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const body = await readJson(request, actionSchema);
  if ("response" in body) return body.response;
  try {
    resolveTargets(engine.manifest, body.data);
  } catch (e) {
    if (e instanceof PlanError) return fail(400, e.message);
    throw e;
  }
  return json({ jobId: rt.startJob(body.data, "web") }, 202);
});
