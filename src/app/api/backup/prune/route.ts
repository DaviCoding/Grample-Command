import { fail, isResponse, json, needEngine, protectedRoute, readJson } from "@/server/http";
import { pruneSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute(async (request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  if (!engine.backup) return fail(409, "Backup não configurado", { code: "backup_not_configured" });
  const body = await readJson(request, pruneSchema);
  if ("response" in body) return body.response;
  const res = await engine.backup.prune({ dryRun: body.data.dryRun });
  return json({
    dryRun: res.dryRun,
    kept: res.kept.length,
    removed: res.removed.map((r) => ({ tier: r.set.tier, id: r.set.id, reason: r.reason })),
  });
});
