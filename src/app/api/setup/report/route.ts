import { json, protectedRoute } from "@/server/http";
import { inspectEnvironment } from "@/server/setup";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = protectedRoute(async (_request, _context, rt) => json(await inspectEnvironment({ home: rt.home, engine: rt.engine, docker: rt.engine?.docker ?? rt.docker, adminConfigured: true })));
