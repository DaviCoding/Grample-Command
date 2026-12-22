import { isDevOnly } from "@/engine/manifest/schema";
import { isResponse, json, needEngine, protectedRoute } from "@/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const stacks = await engine.status();
  return json({
    profile: { id: engine.profile.id, role: engine.profile.role, allowedModes: engine.profile.allowedModes },
    network: engine.manifest.network,
    stacks: engine.manifest.stacks.map((s) => ({
      id: s.id,
      project: s.project,
      watch: s.watch,
      stateful: s.stateful,
      devOnly: isDevOnly(s),
      optionalProfiles: s.optionalProfiles,
      dependsOn: s.dependsOn,
      state: stacks[s.id] ?? null,
    })),
    watches: engine.supervisor.keys(),
    recentJobs: engine.store.listJobs(5),
    startedAt: rt.startedAt,
    maintenance: engine.maintenanceState(),
  });
});
