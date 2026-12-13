import { spawn } from "node:child_process";
import { buildEnv } from "../host/shell";
import { createProcessTools } from "../host/processes";

export interface ManagedProcess {
  kill(): void;
  onExit(cb: (code: number | null) => void): void;
  onLine(cb: (line: string) => void): void;
}

export interface SpawnOptions {
  cwd?: string;
  /** Mesma semântica de RunOptions.env: `undefined` remove a variável herdada de process.env. */
  env?: Record<string, string | undefined>;
}

export type SpawnFn = (cmd: string, args: string[], options: SpawnOptions) => ManagedProcess;

export const realSpawn: SpawnFn = (cmd, args, options) => {
  const child = spawn(cmd, args, {
    cwd: options.cwd,
    env: buildEnv(options.env),
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tools = createProcessTools();
  const lineCallbacks: ((line: string) => void)[] = [];
  const exitCallbacks: ((code: number | null) => void)[] = [];
  const partial = { out: "", err: "" };
  const feed = (key: "out" | "err", chunk: string) => {
    partial[key] += chunk;
    const parts = partial[key].split(/\r?\n/);
    partial[key] = parts.pop() ?? "";
    for (const line of parts) for (const cb of lineCallbacks) cb(line);
  };
  child.stdout?.setEncoding("utf8").on("data", (d: string) => feed("out", d));
  child.stderr?.setEncoding("utf8").on("data", (d: string) => feed("err", d));
  child.on("error", (err) => {
    for (const cb of lineCallbacks) cb(err.message);
    for (const cb of exitCallbacks) cb(127);
  });
  child.on("close", (code) => {
    for (const cb of exitCallbacks) cb(code);
  });
  return {
    kill: () => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (process.platform === "win32") {
        void tools.kill(pid);
        return;
      }
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        child.kill();
      }
    },
    onExit: (cb) => exitCallbacks.push(cb),
    onLine: (cb) => lineCallbacks.push(cb),
  };
};

interface Entry {
  proc: ManagedProcess;
  running: boolean;
  exitCode: number | null;
  lines: string[];
  waiters: (() => void)[];
}

export class Supervisor {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly spawnFn: SpawnFn = realSpawn,
    private readonly maxLines = 500,
  ) {}

  start(key: string, cmd: string, args: string[], options: SpawnOptions & { onLine?: (line: string) => void } = {}): void {
    if (this.isRunning(key)) return;
    const proc = this.spawnFn(cmd, args, { cwd: options.cwd, env: options.env });
    const entry: Entry = { proc, running: true, exitCode: null, lines: [], waiters: [] };
    proc.onLine((line) => {
      entry.lines.push(line);
      if (entry.lines.length > this.maxLines) entry.lines.shift();
      options.onLine?.(line);
    });
    proc.onExit((code) => {
      entry.running = false;
      entry.exitCode = code;
      for (const w of entry.waiters.splice(0)) w();
    });
    this.entries.set(key, entry);
  }

  isRunning(key: string): boolean {
    return this.entries.get(key)?.running ?? false;
  }

  exitCode(key: string): number | null {
    return this.entries.get(key)?.exitCode ?? null;
  }

  logs(key: string, last = 50): string[] {
    const lines = this.entries.get(key)?.lines ?? [];
    return lines.slice(Math.max(0, lines.length - last));
  }

  keys(): string[] {
    return [...this.entries.keys()].filter((k) => this.isRunning(k));
  }

  async stop(key: string, timeoutMs = 5000): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry || !entry.running) return;
    const exited = new Promise<void>((resolve) => entry.waiters.push(resolve));
    entry.proc.kill();
    await Promise.race([exited, new Promise<void>((r) => setTimeout(r, timeoutMs))]);
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.keys().map((k) => this.stop(k)));
  }
}
