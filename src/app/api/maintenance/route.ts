import { clientKey, fail, isResponse, json, needEngine, protectedRoute, readJson } from "@/server/http";
import { maintenanceSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute((_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  return json({ active: engine.maintenanceState(), config: engine.manifest.maintenance ?? null });
});

/** Entrar ou sair da manutenção. Exige a senha do administrador e responde 202 com o job. */
export const POST = protectedRoute(async (request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const body = await readJson(request, maintenanceSchema);
  if ("response" in body) return body.response;
  const key = `maintenance:${clientKey(request)}`;
  const gate = rt.limiter.check(key);
  if (!gate.allowed) {
    return json({ error: "Muitas tentativas. Tente novamente mais tarde.", retryAfterSec: gate.retryAfterSec }, 429, { "Retry-After": String(gate.retryAfterSec) });
  }
  if (!(await rt.auth.verify(body.data.password))) {
    rt.limiter.fail(key);
    engine.store.audit({ ts: Date.now(), actor: "web", event: "maintenance.denied", detail: { action: body.data.action } });
    return fail(401, "Senha incorreta");
  }
  rt.limiter.reset(key);
  const prep = await engine.prepareMaintenance(body.data.action, body.data.scope);
  if (!prep.ok) return fail(prep.code === "invalid" ? 400 : 409, prep.error, { code: prep.code });
  const jobId = rt.startMaintenance(prep, "web");
  return json(
    { jobId, action: prep.action, scope: prep.scope, warnings: prep.warnings, steps: prep.plan.steps.map((s) => ({ id: s.id, label: s.label })) },
    202,
  );
});
