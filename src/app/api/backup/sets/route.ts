import { fail, isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  if (!engine.backup) return fail(409, "Backup não configurado", { code: "backup_not_configured" });
  const sets = await engine.backup.list();
  return json({ sets: sets.map(({ objects, ...s }) => ({ ...s, objects: objects.length })) });
});
