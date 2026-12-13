import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";

export interface RunOptions {
  cwd?: string;
  /**
   * Variáveis a somar ao ambiente herdado de process.env.
   * Um valor `undefined` REMOVE a variável do ambiente do processo filho
   * (útil para não vazar o PORT do Command para o `docker compose`).
   */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export type Exec = (cmd: string, args: string[], options?: RunOptions) => Promise<RunResult>;

const CAPTURE_LIMIT = 2_000_000;

function cap(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > CAPTURE_LIMIT ? next.slice(next.length - CAPTURE_LIMIT) : next;
}

/**
 * Monta o ambiente do processo filho: herda process.env e aplica `overrides`.
 * `undefined` em `overrides` remove a variável. No Windows os nomes de variáveis
 * não diferenciam maiúsculas/minúsculas, então a comparação também não diferencia.
 */
export function buildEnv(
  overrides: Record<string, string | undefined> = {},
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const insensitive = platform === "win32";

  const removeKey = (key: string) => {
    if (!insensitive) {
      delete env[key];
      return;
    }
    const lower = key.toLowerCase();
    for (const existing of Object.keys(env)) {
      if (existing.toLowerCase() === lower) delete env[existing];
    }
  };

  for (const [key, value] of Object.entries(overrides)) {
    removeKey(key);
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export const exec: Exec = (cmd, args, options = {}) =>
  new Promise<RunResult>((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const partial = { stdout: "", stderr: "" };

    const emit = (stream: "stdout" | "stderr", chunk: string) => {
      if (!options.onLine) return;
      partial[stream] += chunk;
      const parts = partial[stream].split(/\r?\n/);
      partial[stream] = parts.pop() ?? "";
      for (const line of parts) options.onLine(line, stream);
    };
    const flush = () => {
      if (!options.onLine) return;
      for (const stream of ["stdout", "stderr"] as const) {
        if (partial[stream]) options.onLine(partial[stream], stream);
        partial[stream] = "";
      }
    };
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      flush();
      resolve({ code, stdout, stderr, timedOut, durationMs: Date.now() - started });
    };

    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd: options.cwd,
        env: buildEnv(options.env),
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      stderr = String((e as Error).message);
      finish(126);
      return;
    }

    child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      stdout = cap(stdout, d);
      emit("stdout", d);
    });
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      stderr = cap(stderr, d);
      emit("stderr", d);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      stderr = cap(stderr, err.message);
      finish(err.code === "ENOENT" ? 127 : 126);
    });
    child.on("close", (code) => finish(code ?? (timedOut ? 124 : 1)));

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs);
    }
    if (options.signal) {
      if (options.signal.aborted) child.kill("SIGKILL");
      else options.signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    }
  });

export interface FileRunOptions {
  cwd?: string;
  stdinFile?: string;
  stdoutFile?: string;
  timeoutMs?: number;
}

export interface FileRunResult {
  code: number;
  stderr: string;
  timedOut: boolean;
}

export type ExecFiles = (cmd: string, args: string[], options?: FileRunOptions) => Promise<FileRunResult>;

export const execFiles: ExecFiles = (cmd, args, options = {}) =>
  new Promise<FileRunResult>((resolve) => {
    const fds: number[] = [];
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const fd of fds) {
        try {
          closeSync(fd);
        } catch {
          continue;
        }
      }
      resolve({ code, stderr, timedOut });
    };
    let child: ChildProcess;
    try {
      const stdin = options.stdinFile ? openSync(options.stdinFile, "r") : "ignore";
      if (typeof stdin === "number") fds.push(stdin);
      const stdout = options.stdoutFile ? openSync(options.stdoutFile, "w") : "ignore";
      if (typeof stdout === "number") fds.push(stdout);
      child = spawn(cmd, args, { cwd: options.cwd, shell: false, windowsHide: true, stdio: [stdin, stdout, "pipe"] });
    } catch (e) {
      stderr = (e as Error).message;
      finish(126);
      return;
    }
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      stderr = cap(stderr, d);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      stderr = cap(stderr, err.message);
      finish(err.code === "ENOENT" ? 127 : 126);
    });
    child.on("close", (code) => finish(code ?? (timedOut ? 124 : 1)));
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs);
    }
  });
