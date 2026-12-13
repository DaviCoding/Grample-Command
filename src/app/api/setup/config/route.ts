import { fail, json, protectedRoute, readJson } from "@/server/http";
import { saveConfig, setupConfigSchema } from "@/server/setup";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute(async (request, _context, rt) => {
  const body = await readJson(request, setupConfigSchema);
  if ("response" in body) return body.response;
  try {
    saveConfig(rt.home, body.data);
  } catch (e) {
    return fail(400, (e as Error).message);
  }
  await rt.reload();
  return json({ ok: true, engineReady: rt.engine !== null, configError: rt.configError });
});
