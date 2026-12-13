import type { Exec } from "../host/shell";

export interface ContainerDetail {
  name: string;
  exists: boolean;
  status: string;
  health: string | null;
  restartCount: number;
  oomKilled: boolean;
  exitCode: number | null;
  startedAt: number | null;
  failingStreak: number;
  lastHealthOutput: string | null;
}

interface InspectItem {
  Name?: string;
  RestartCount?: number;
  State?: {
    Status?: string;
    OOMKilled?: boolean;
    ExitCode?: number;
    StartedAt?: string;
    Health?: { Status?: string; FailingStreak?: number; Log?: { Output?: string }[] } | null;
  };
}

function missing(name: string): ContainerDetail {
  return { name, exists: false, status: "missing", health: null, restartCount: 0, oomKilled: false, exitCode: null, startedAt: null, failingStreak: 0, lastHealthOutput: null };
}

function parseStart(text: string | undefined): number | null {
  if (!text) return null;
  const ms = Date.parse(text);
  // "0001-01-01T00:00:00Z" significa "nunca iniciou"
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export async function inspectDetails(exec: Exec, names: string[]): Promise<Record<string, ContainerDetail>> {
  const result: Record<string, ContainerDetail> = Object.fromEntries(names.map((n) => [n, missing(n)]));
  if (names.length === 0) return result;
  const res = await exec("docker", ["inspect", "--type", "container", ...names], { timeoutMs: 20000 });
  let items: InspectItem[] = [];
  try {
    const parsed: unknown = JSON.parse(res.stdout || "[]");
    if (Array.isArray(parsed)) items = parsed as InspectItem[];
  } catch {
    return result;
  }
  for (const item of items) {
    const name = (item.Name ?? "").replace(/^\//, "");
    if (!(name in result)) continue;
    const log = item.State?.Health?.Log ?? [];
    const last = log.length ? (log[log.length - 1]?.Output ?? "").trim() : "";
    result[name] = {
      name,
      exists: true,
      status: item.State?.Status ?? "unknown",
      health: item.State?.Health?.Status ?? null,
      restartCount: item.RestartCount ?? 0,
      oomKilled: item.State?.OOMKilled ?? false,
      exitCode: item.State?.ExitCode ?? null,
      startedAt: parseStart(item.State?.StartedAt),
      failingStreak: item.State?.Health?.FailingStreak ?? 0,
      lastHealthOutput: last ? last.slice(0, 300) : null,
    };
  }
  return result;
}
