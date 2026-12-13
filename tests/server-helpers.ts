import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { backupConfigSchema } from "../src/engine/backup/config";
import { MemoryStore } from "../src/engine/backup/objects";
import { configSchema } from "../src/engine/config";
import type { Exec } from "../src/engine/host/shell";
import { redisConfigSchema, type RedisConfig } from "../src/engine/redis/config";
import type { Engine } from "../src/engine/engine";
import { createRuntime, setRuntime, type CommandRuntime } from "../src/server/runtime";
import { FakeDocker, FakeFs, makeEngine } from "./helpers";
import type { Supervisor } from "../src/engine/run/supervisor";

export const PASSWORD = "uma senha bem forte 1";

export interface Booted {
  rt: CommandRuntime;
  home: string;
  docker: FakeDocker;
  engine: Engine | null;
  fs: FakeFs;
  cookie: string;
}

export async function boot(options: { engine?: boolean; role?: "server" | "dev"; backup?: boolean; admin?: boolean; scheduleOnDev?: boolean; exec?: Exec; redis?: Partial<RedisConfig>; supervisor?: Supervisor } = {}): Promise<Booted> {
  const home = mkdtempSync(path.join(tmpdir(), "gcmd-api-"));
  copyFileSync(path.resolve(__dirname, "../grample.manifest.json"), path.join(home, "grample.manifest.json"));
  const made = makeEngine({
    role: options.role ?? "dev",
    exec: options.exec,
    supervisor: options.supervisor,
    redis: redisConfigSchema.parse(options.redis ?? {}),
    backup: options.backup ? { config: backupConfigSchema.parse({ scheduleOnDev: options.scheduleOnDev ?? false }), objects: new MemoryStore() } : undefined,
  });
  const withEngine = options.engine !== false;
  const rt = await createRuntime({
    env: { COMMAND_HOME: home },
    docker: made.docker,
    engineFactory: async () => {
      if (!withEngine) throw new Error("root: defina 'root' no manifesto");
      return { engine: made.engine, config: configSchema.parse({ backup: { scheduleOnDev: options.scheduleOnDev ?? false } }) };
    },
  });
  setRuntime(rt);
  let cookie = "";
  if (options.admin !== false) {
    await rt.auth.setPassword(PASSWORD);
    const { signSession } = await import("../src/server/auth");
    cookie = `command_session=${encodeURIComponent(signSession(rt.auth.secret(), rt.auth.passwordVersion(), Date.now()))}`;
  }
  return { rt, home, docker: made.docker, engine: withEngine ? made.engine : null, fs: made.fs, cookie };
}

export interface CallOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
  rawBody?: string;
  contentType?: string | null;
  signal?: AbortSignal;
}

export function request(pathname: string, options: CallOptions = {}): Request {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { host: "localhost:4000", ...options.headers };
  if (method !== "GET") headers.origin ??= "http://localhost:4000";
  if (options.cookie) headers.cookie = options.cookie;
  let body: string | undefined;
  if (options.rawBody !== undefined) body = options.rawBody;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined && options.contentType !== null) headers["content-type"] = options.contentType ?? "application/json";
  return new Request(`http://localhost:4000${pathname}`, { method, headers, body, signal: options.signal });
}

export async function body<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

export function cookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  return raw.split(";")[0]!;
}

export async function waitFor<T>(fn: () => T | Promise<T>, predicate: (v: T) => boolean, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error("tempo esgotado aguardando condição");
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function seedRoot(layout: Record<string, string[]>): string {
  const root = mkdtempSync(path.join(tmpdir(), "gcmd-root-"));
  for (const [dir, files] of Object.entries(layout)) {
    mkdirSync(path.join(root, dir), { recursive: true });
    for (const f of files) writeFileSync(path.join(root, dir, f), "");
  }
  return root;
}
