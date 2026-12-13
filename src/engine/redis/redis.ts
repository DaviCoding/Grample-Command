import type { Exec } from "../host/shell";
import { tail } from "../util";

export type RedisType = "string" | "list" | "set" | "zset" | "hash" | "stream" | "none" | string;

export interface RedisKeyInfo {
  key: string;
  type: RedisType;
  /** Milissegundos; -1 = sem expiração; -2 = não existe. */
  ttlMs: number;
}

export interface RedisScanResult {
  keys: RedisKeyInfo[];
  cursor: string;
  done: boolean;
  dbSize: number;
}

export interface RedisKeyValue {
  key: string;
  type: RedisType;
  ttlMs: number;
  size: number;
  /** string: texto; list/set: itens; hash/zset: lista plana [campo, valor, ...]; stream: entradas. */
  value: unknown;
  truncated: boolean;
}

export interface RedisInfo {
  version: string | null;
  uptimeSec: number | null;
  usedMemory: number | null;
  maxMemory: number | null;
  maxMemoryPolicy: string | null;
  connectedClients: number | null;
  evictedKeys: number | null;
  rdbLastBgsaveOk: boolean | null;
  keys: number | null;
}

export class RedisError extends Error {
  constructor(
    message: string,
    readonly code: "unavailable" | "protected" | "invalid" | "failed" = "failed",
  ) {
    super(message);
    this.name = "RedisError";
  }
}

export interface RedisAdminDeps {
  exec: Exec;
  container: string;
  db: number;
  protectedPrefixes: string[];
  maxDeleteKeys: number;
  timeoutMs?: number;
}

// A senha nunca passa por argumentos: vem do ambiente do próprio container (como no backup)
// e é exportada como REDISCLI_AUTH. Os argumentos do Redis chegam como parâmetros posicionais,
// então nada que o usuário digita é interpretado pelo shell.
const WRAPPER =
  'db="$1"; shift; if [ -n "$REDIS_PASSWORD" ]; then export REDISCLI_AUTH="$REDIS_PASSWORD"; fi; exec redis-cli --no-auth-warning -n "$db" "$@"';

const SCAN_SCRIPT =
  "local r = redis.call('SCAN', ARGV[1], 'MATCH', ARGV[2], 'COUNT', ARGV[3]) " +
  "local out = {} " +
  "for _, k in ipairs(r[2]) do out[#out+1] = {k = k, t = redis.call('TYPE', k)['ok'], ttl = redis.call('PTTL', k)} end " +
  "return cjson.encode({cursor = r[1], keys = out, dbsize = redis.call('DBSIZE')})";

const GET_SCRIPT =
  "local k = KEYS[1] " +
  "local lim = tonumber(ARGV[1]) " +
  "local t = redis.call('TYPE', k)['ok'] " +
  "local n = 0 " +
  "local v = cjson.null " +
  "if t == 'string' then n = redis.call('STRLEN', k); v = redis.call('GETRANGE', k, 0, lim - 1) " +
  "elseif t == 'list' then n = redis.call('LLEN', k); v = redis.call('LRANGE', k, 0, lim - 1) " +
  "elseif t == 'set' then n = redis.call('SCARD', k); v = redis.call('SSCAN', k, 0, 'COUNT', lim)[2] " +
  "elseif t == 'zset' then n = redis.call('ZCARD', k); v = redis.call('ZRANGE', k, 0, lim - 1, 'WITHSCORES') " +
  "elseif t == 'hash' then n = redis.call('HLEN', k); v = redis.call('HSCAN', k, 0, 'COUNT', lim)[2] " +
  "elseif t == 'stream' then n = redis.call('XLEN', k); v = redis.call('XRANGE', k, '-', '+', 'COUNT', lim) end " +
  "return cjson.encode({type = t, ttl = redis.call('PTTL', k), size = n, value = v})";

const MAX_SCAN_ROUNDS = 40;
const VALUE_LIMIT = 200; // itens (ou bytes, para string) devolvidos por chave
const STRING_LIMIT = 8192;

function asArray(value: unknown): unknown[] {
  // cjson transforma tabela Lua vazia em {}
  return Array.isArray(value) ? value : [];
}

function parseInfo(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

const num = (v: string | undefined): number | null => {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export class RedisAdmin {
  constructor(private readonly deps: RedisAdminDeps) {}

  get container(): string {
    return this.deps.container;
  }

  get protectedPrefixes(): string[] {
    return this.deps.protectedPrefixes;
  }

  get maxDeleteKeys(): number {
    return this.deps.maxDeleteKeys;
  }

  private async cli(args: string[], timeoutMs = this.deps.timeoutMs ?? 20000): Promise<string> {
    const res = await this.deps.exec("docker", ["exec", this.deps.container, "sh", "-c", WRAPPER, "sh", String(this.deps.db), ...args], { timeoutMs });
    if (res.code !== 0) {
      const reason = tail(res.stderr || res.stdout, 3) || `código ${res.code}`;
      throw new RedisError(res.code === 127 ? "docker não encontrado" : `Redis indisponível: ${reason}`, "unavailable");
    }
    return res.stdout;
  }

  private async script<T>(source: string, keys: string[], argv: string[]): Promise<T> {
    const out = (await this.cli(["EVAL", source, String(keys.length), ...keys, ...argv])).trim();
    try {
      return JSON.parse(out) as T;
    } catch {
      throw new RedisError(`Resposta inesperada do Redis: ${out.slice(0, 200)}`);
    }
  }

  isProtected(key: string): boolean {
    return this.deps.protectedPrefixes.some((p) => key.startsWith(p));
  }

  async scan(options: { pattern?: string; cursor?: string; limit?: number } = {}): Promise<RedisScanResult> {
    const pattern = options.pattern?.trim() || "*";
    if (pattern.length > 200) throw new RedisError("Padrão muito longo", "invalid");
    let cursor = options.cursor ?? "0";
    if (!/^\d+$/.test(cursor)) throw new RedisError("Cursor inválido", "invalid");
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    const count = String(Math.min(500, Math.max(50, limit)));
    const keys: RedisKeyInfo[] = [];
    let dbSize = 0;
    let rounds = 0;
    do {
      const page = await this.script<{ cursor: string; keys: unknown; dbsize: number }>(SCAN_SCRIPT, [], [cursor, pattern, count]);
      for (const item of asArray(page.keys) as { k: string; t: string; ttl: number }[]) keys.push({ key: item.k, type: item.t, ttlMs: item.ttl });
      cursor = String(page.cursor);
      dbSize = page.dbsize;
      rounds++;
    } while (cursor !== "0" && keys.length < limit && rounds < MAX_SCAN_ROUNDS);
    return { keys, cursor, done: cursor === "0", dbSize };
  }

  async get(key: string): Promise<RedisKeyValue | null> {
    if (!key || key.length > 1024) throw new RedisError("Nome de chave inválido", "invalid");
    const r = await this.script<{ type: string; ttl: number; size: number; value: unknown }>(GET_SCRIPT, [key], [String(VALUE_LIMIT)]);
    if (r.type === "none") return null;
    let value = r.value;
    let truncated: boolean;
    if (r.type === "string") {
      truncated = r.size > STRING_LIMIT;
      value = typeof value === "string" ? value.slice(0, STRING_LIMIT) : "";
    } else {
      const items = asArray(value);
      value = items;
      const shown = r.type === "hash" || r.type === "zset" ? items.length / 2 : items.length;
      truncated = r.size > shown;
    }
    return { key, type: r.type, ttlMs: r.ttl, size: r.size, value, truncated };
  }

  /** Apaga chaves explícitas com UNLINK. Nada é apagado se alguma estiver protegida. */
  async delete(keys: string[]): Promise<{ requested: number; deleted: number }> {
    const unique = [...new Set(keys)];
    if (unique.length === 0) throw new RedisError("Nenhuma chave informada", "invalid");
    if (unique.length > this.deps.maxDeleteKeys) throw new RedisError(`No máximo ${this.deps.maxDeleteKeys} chaves por operação`, "invalid");
    if (unique.some((k) => !k || k.length > 1024)) throw new RedisError("Nome de chave inválido", "invalid");
    const blocked = unique.filter((k) => this.isProtected(k));
    if (blocked.length > 0) {
      throw new RedisError(`Chaves protegidas não podem ser apagadas: ${blocked.slice(0, 5).join(", ")}${blocked.length > 5 ? "…" : ""}`, "protected");
    }
    const out = (await this.cli(["UNLINK", ...unique])).trim();
    const deleted = Number(out);
    if (!Number.isInteger(deleted)) throw new RedisError(`Resposta inesperada do Redis: ${out.slice(0, 200)}`);
    return { requested: unique.length, deleted };
  }

  async info(): Promise<RedisInfo> {
    const info = parseInfo(await this.cli(["INFO"]));
    const db = info[`db${this.deps.db}`] ?? "";
    const keys = /keys=(\d+)/.exec(db)?.[1];
    return {
      version: info.redis_version ?? null,
      uptimeSec: num(info.uptime_in_seconds),
      usedMemory: num(info.used_memory),
      maxMemory: num(info.maxmemory),
      maxMemoryPolicy: info.maxmemory_policy ?? null,
      connectedClients: num(info.connected_clients),
      evictedKeys: num(info.evicted_keys),
      rdbLastBgsaveOk: info.rdb_last_bgsave_status === undefined ? null : info.rdb_last_bgsave_status === "ok",
      keys: keys === undefined ? 0 : Number(keys),
    };
  }
}
