import type { Exec } from "../host/shell";
import { tail } from "../util";
import { parseBytes, parsePair, parsePercent } from "./units";

export interface ContainerSample {
  name: string;
  /** 100 = um núcleo inteiro; pode passar de 100 em containers com vários núcleos. */
  cpu: number | null;
  memBytes: number | null;
  memLimit: number | null;
  memPercent: number | null;
  netRx: number | null;
  netTx: number | null;
  blockRead: number | null;
  blockWrite: number | null;
  pids: number | null;
}

export interface MetricsSample {
  ts: number;
  containers: Record<string, ContainerSample>;
  diskFreeBytes: number | null;
}

interface StatsLine {
  Name?: string;
  CPUPerc?: string;
  MemUsage?: string;
  MemPerc?: string;
  NetIO?: string;
  BlockIO?: string;
  PIDs?: string;
}

export function parseStats(stdout: string): ContainerSample[] {
  const out: ContainerSample[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let item: StatsLine;
    try {
      item = JSON.parse(line) as StatsLine;
    } catch {
      continue;
    }
    if (!item.Name) continue;
    const [memBytes, memLimit] = parsePair(item.MemUsage);
    const [netRx, netTx] = parsePair(item.NetIO);
    const [blockRead, blockWrite] = parsePair(item.BlockIO);
    const pids = Number(item.PIDs);
    out.push({
      name: item.Name,
      cpu: parsePercent(item.CPUPerc),
      memBytes,
      memLimit,
      memPercent: parsePercent(item.MemPerc),
      netRx,
      netTx,
      blockRead,
      blockWrite,
      pids: Number.isFinite(pids) && item.PIDs !== "--" ? pids : null,
    });
  }
  return out;
}

export interface MetricsDeps {
  exec: Exec;
  /** Containers que interessam (os demais em execução são ignorados). */
  names: () => string[];
  diskFree: () => number | null;
  now?: () => number;
  capacity?: number;
  minIntervalMs?: number;
}

/**
 * Amostragem preguiçosa: só consulta o Docker quando alguém pede (painel aberto) e no
 * máximo uma vez a cada `minIntervalMs`. O histórico fica em memória e se perde ao reiniciar.
 */
export class MetricsService {
  private readonly buffer: MetricsSample[] = [];
  private readonly capacity: number;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private inflight: Promise<void> | null = null;
  lastError: string | null = null;

  constructor(private readonly deps: MetricsDeps) {
    this.capacity = deps.capacity ?? 360;
    this.minIntervalMs = deps.minIntervalMs ?? 4000;
    this.now = deps.now ?? Date.now;
  }

  latest(): MetricsSample | null {
    return this.buffer[this.buffer.length - 1] ?? null;
  }

  history(options: { since?: number; limit?: number } = {}): MetricsSample[] {
    const since = options.since;
    const limit = Math.max(1, options.limit ?? 120);
    const items = since === undefined ? this.buffer : this.buffer.filter((s) => s.ts > since);
    return items.slice(Math.max(0, items.length - limit));
  }

  /** Coleta uma amostra nova se a última estiver velha. Nunca lança: o erro fica em `lastError`. */
  async refresh(): Promise<void> {
    const last = this.latest();
    if (last && this.now() - last.ts < this.minIntervalMs) return;
    if (!this.inflight) {
      this.inflight = this.collect().finally(() => {
        this.inflight = null;
      });
    }
    await this.inflight;
  }

  private async collect(): Promise<void> {
    try {
      const res = await this.deps.exec("docker", ["stats", "--no-stream", "--format", "{{json .}}"], { timeoutMs: 20000 });
      if (res.code !== 0) {
        this.lastError = tail(res.stderr || res.stdout, 2) || `docker stats saiu com código ${res.code}`;
        return;
      }
      const wanted = new Set(this.deps.names());
      const containers: Record<string, ContainerSample> = {};
      for (const sample of parseStats(res.stdout)) if (wanted.has(sample.name)) containers[sample.name] = sample;
      this.buffer.push({ ts: this.now(), containers, diskFreeBytes: this.deps.diskFree() });
      if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message;
    }
  }
}
