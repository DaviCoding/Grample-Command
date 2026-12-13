import { fail, isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute((_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  if (!engine.backup) return fail(409, "Backup não configurado", { code: "backup_not_configured" });
  if (rt.backup.running) return fail(409, "Já existe um backup em andamento", { code: "backup_running" });
  void rt.runBackup("manual").catch((e: unknown) => console.error(`[command] backup falhou: ${(e as Error).message}`));
  return json({ started: true }, 202);
});
