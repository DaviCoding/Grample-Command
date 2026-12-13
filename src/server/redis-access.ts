import { REDIS_COOKIE, parseCookies, verifyElevation } from "./auth";
import { fail } from "./http";
import type { CommandRuntime } from "./runtime";

export const REDIS_SCOPE = "redis";

/** Exige o desbloqueio recente (senha digitada). Devolve a expiração ou uma resposta 403. */
export function requireRedisUnlock(request: Request, rt: CommandRuntime): { expiresAt: number } | Response {
  const token = parseCookies(request.headers.get("cookie"))[REDIS_COOKIE];
  const payload = token ? verifyElevation(rt.auth.secret(), token, REDIS_SCOPE, Date.now(), rt.auth.passwordVersion()) : null;
  if (!payload) return fail(403, "Acesso ao Redis bloqueado: informe a senha", { code: "redis_locked" });
  return { expiresAt: payload.exp };
}

export function needRedis(rt: CommandRuntime): import("../engine/redis/redis").RedisAdmin | Response {
  const engine = rt.engine;
  if (!engine) return fail(409, "O Command ainda não está configurado", { code: "not_configured" });
  return engine.redis ?? fail(409, "Acesso ao Redis desabilitado na configuração", { code: "redis_disabled" });
}
