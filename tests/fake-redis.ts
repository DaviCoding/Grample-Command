import type { Exec, RunResult } from "../src/engine/host/shell";

export type Calls = { cmd: string; args: string[] }[];

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false, durationMs: 1 });
const globToRegex = (g: string) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);

export interface FakeEntry {
  type: string;
  value: unknown;
  ttl?: number;
}

/** Redis falso por trás de `docker exec ... redis-cli`: entende o que o RedisAdmin envia. */
export function fakeRedis(data: Record<string, FakeEntry>, options: { pageSize?: number; info?: string; fail?: string } = {}) {
  const store = new Map(Object.entries(data));
  const calls: Calls = [];
  const exec: Exec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (options.fail) return { code: 1, stdout: "", stderr: options.fail, timedOut: false, durationMs: 1 };
    const i = args.indexOf("sh", 4); // ["exec", container, "sh", "-c", WRAPPER, "sh", db, ...redisArgs]
    const redisArgs = args.slice(i + 2);
    const [command, ...rest] = redisArgs;
    if (command === "INFO") return ok(options.info ?? "redis_version:7.4.0\r\nused_memory:1048576\r\nmaxmemory:0\r\nconnected_clients:3\r\nevicted_keys:0\r\nrdb_last_bgsave_status:ok\r\ndb0:keys=2,expires=0\r\n");
    if (command === "UNLINK") {
      let n = 0;
      for (const k of rest) if (store.delete(k)) n++;
      return ok(`${n}\n`);
    }
    if (command === "EVAL") {
      const script = rest[0]!;
      const numKeys = Number(rest[1]);
      const keys = rest.slice(2, 2 + numKeys);
      const argv = rest.slice(2 + numKeys);
      if (script.includes("'SCAN'")) {
        const [cursor, pattern] = argv as [string, string];
        const all = [...store.keys()].filter((k) => globToRegex(pattern).test(k));
        const size = options.pageSize ?? all.length + 1;
        const start = Number(cursor);
        const page = all.slice(start, start + size);
        const next = start + size >= all.length ? 0 : start + size;
        const keysJson = page.map((k) => ({ k, t: store.get(k)!.type, ttl: store.get(k)!.ttl ?? -1 }));
        // cjson devolve {} para tabela vazia
        return ok(JSON.stringify({ cursor: String(next), keys: keysJson.length ? keysJson : {}, dbsize: store.size }) + "\n");
      }
      const e = store.get(keys[0]!);
      if (!e) return ok(JSON.stringify({ type: "none", ttl: -2, size: 0 }) + "\n");
      const size = e.type === "string" ? String(e.value).length : Array.isArray(e.value) ? (e.type === "hash" || e.type === "zset" ? e.value.length / 2 : e.value.length) : 0;
      return ok(JSON.stringify({ type: e.type, ttl: e.ttl ?? -1, size, value: e.value }) + "\n");
    }
    return { code: 1, stdout: "", stderr: `comando desconhecido ${String(command)}`, timedOut: false, durationMs: 1 };
  };
  return { exec, calls, store };
}
