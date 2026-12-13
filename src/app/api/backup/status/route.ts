import { resolveR2 } from "@/engine/backup/config";
import { isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute((_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const cfg = rt.config?.backup;
  return json({
    enabled: cfg?.enabled ?? false,
    credentials: resolveR2(process.env) !== null,
    encryption: Boolean(process.env.BACKUP_ENCRYPTION_KEY),
    bucket: process.env.BACKUP_R2_BUCKET || "database-backups",
    prefix: engine.backup?.prefix ?? cfg?.prefix ?? "",
    schedule: cfg ? { time: cfg.time, timezone: cfg.timezone } : null,
    retention: cfg?.retention ?? null,
    scheduler: rt.scheduler !== null,
    running: rt.backup.running,
    lastRun: rt.backup.last,
    lastSuccess: engine.store.lastSuccessfulBackup(),
    recent: engine.store.listBackups(10),
  });
});
