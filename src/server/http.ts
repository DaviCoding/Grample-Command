import type { z } from "zod";
import { SESSION_COOKIE, parseCookies, sameOrigin, verifySession } from "./auth";
import { getRuntime, type CommandRuntime } from "./runtime";
import type { Engine } from "../engine/engine";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function fail(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: message, ...extra }, status);
}

export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<{ data: T } | { response: Response }> {
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return { response: fail(415, "Use Content-Type: application/json") };
  }
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { response: fail(400, "JSON inválido") };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { response: fail(400, "Requisição inválida", { issues: parsed.error.issues.map((i) => `${i.path.join(".") || "(raiz)"}: ${i.message}`) }) };
  }
  return { data: parsed.data };
}

export function clientKey(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
}

export type Handler<C> = (request: Request, context: C, rt: CommandRuntime) => Promise<Response> | Response;

async function guarded<C>(request: Request, context: C, handler: Handler<C>, requireSession: boolean): Promise<Response> {
  try {
    const rt = await getRuntime();
    if (requireSession) {
      if (!rt.auth.isConfigured()) return fail(409, "Configuração inicial pendente", { code: "setup_required" });
      const token = parseCookies(request.headers.get("cookie"))[SESSION_COOKIE];
      if (!token || !verifySession(rt.auth.secret(), token, Date.now(), rt.auth.passwordVersion())) {
        return fail(401, "Não autenticado", { code: "unauthenticated" });
      }
    }
    if (!SAFE_METHODS.has(request.method) && !sameOrigin(request)) return fail(403, "Origem não permitida");
    return await handler(request, context, rt);
  } catch (e) {
    console.error(`[command] erro em ${request.method} ${new URL(request.url).pathname}: ${(e as Error).message}`);
    return fail(500, (e as Error).message);
  }
}

export function protectedRoute<C = unknown>(handler: Handler<C>): (request: Request, context: C) => Promise<Response> {
  return (request, context) => guarded(request, context, handler, true);
}

export function publicRoute<C = unknown>(handler: Handler<C>): (request: Request, context: C) => Promise<Response> {
  return (request, context) => guarded(request, context, handler, false);
}

export function needEngine(rt: CommandRuntime): Engine | Response {
  return rt.engine ?? fail(409, "O Command ainda não está configurado", { code: "not_configured", detail: rt.configError });
}

export function isResponse(value: unknown): value is Response {
  return value instanceof Response;
}
