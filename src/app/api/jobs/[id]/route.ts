import { fail, isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (_request, context: { params: Promise<{ id: string }> }, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const { id } = await context.params;
  const job = engine.store.getJob(id);
  if (job) return json(job);
  return rt.pendingJobs.has(id) ? json({ id, status: "pending", steps: [] }) : fail(404, "Job não encontrado");
});
