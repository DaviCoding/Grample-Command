import { fail, json, protectedRoute } from "@/server/http";
import { createNetwork } from "@/server/setup";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute(async (_request, _context, rt) => {
  const res = await createNetwork({ home: rt.home, engine: rt.engine, docker: rt.engine?.docker ?? rt.docker, adminConfigured: true });
  return res.ok ? json(res) : fail(502, res.error ?? "Falha ao criar a rede", { name: res.name });
});
