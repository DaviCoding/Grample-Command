import { exec, type Exec } from "./shell";

export interface ProcInfo {
  pid: number;
  ppid: number;
  cmd: string;
}

export interface ProcessTools {
  readonly selfPid: number;
  list(): Promise<ProcInfo[]>;
  kill(pid: number): Promise<void>;
  alive(pid: number): boolean;
}

export function parsePs(stdout: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! });
  }
  return out;
}

export function parsePowerShell(stdout: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+),(\d+),(.*)$/.exec(line.trim());
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! });
  }
  return out;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const DOCKER_EXECUTABLE = /^\s*"?(?:[^"]*[\\/])?(?:com\.docker\.cli|docker(?:-compose)?)(?:\.exe)?"?(?=\s)/i;

export function findWatchers(procs: ProcInfo[], project: string): ProcInfo[] {
  const named = new RegExp(`(^|\\s)-p\\s+${escapeRegExp(project)}(\\s|$)`);
  const watch = /(^|\s)watch(\s|$)/;
  return procs.filter((p) => DOCKER_EXECUTABLE.test(p.cmd) && /(^|\s)compose(\s|$)/i.test(p.cmd) && named.test(p.cmd) && watch.test(p.cmd));
}

export function descendantsOf(procs: ProcInfo[], root: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const seen = new Set<number>();
  const queue = [root];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return seen;
}

export function isOrphan(proc: ProcInfo, alive: (pid: number) => boolean): boolean {
  return proc.ppid <= 1 || !alive(proc.ppid);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const POWERSHELL_LIST = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.CommandLine)" }';

export function createProcessTools(run: Exec = exec, platform: NodeJS.Platform = process.platform): ProcessTools {
  return {
    selfPid: process.pid,

    async list() {
      if (platform === "win32") {
        const encoded = Buffer.from(POWERSHELL_LIST, "utf16le").toString("base64");
        const res = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { timeoutMs: 30000 });
        return res.code === 0 ? parsePowerShell(res.stdout) : [];
      }
      const res = await run("ps", ["-eo", "pid=,ppid=,args="], { timeoutMs: 15000 });
      return res.code === 0 ? parsePs(res.stdout) : [];
    },

    async kill(pid) {
      if (platform === "win32") {
        await run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeoutMs: 15000 });
        return;
      }
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        return;
      }
      for (let i = 0; i < 15 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 200));
      if (isAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          return;
        }
      }
    },

    alive: isAlive,
  };
}
