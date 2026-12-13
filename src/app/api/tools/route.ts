import { fail, isResponse, json, needEngine, protectedRoute, readJson } from "@/server/http";
import { toolActionSchema } from "@/server/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (_request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  return json({ tools: await engine.tools.list() });
});

export const POST = protectedRoute(async (request, _context, rt) => {
  const engine = needEngine(rt);
  if (isResponse(engine)) return engine;
  const body = await readJson(request, toolActionSchema);
  if ("response" in body) return body.response;
  const { id, action } = body.data;
  if (!engine.tools.ids.includes(id)) return fail(404, `Ferramenta desconhecida: ${id}`);
  if (engine.tools.isBusy(id)) return fail(409, "Já existe uma operação em andamento", { code: "tool_busy" });
  const run = action === "start" ? engine.tools.start(id, "web") : engine.tools.stop(id, "web");
  void run.catch((e: unknown) => console.error(`[command] ferramenta ${id} falhou: ${(e as Error).message}`));
  return json({ started: true }, 202);
});
