import type { Exec } from "../host/shell";
import type { RedisAdmin, RedisInfo } from "../redis/redis";
import type { StackState } from "../types";
import { tail } from "../util";
import type { ContainerDetail } from "./inspect";
import type { MetricsSample } from "./metrics";
import { formatBytes } from "./units";

export type CheckStatus = "ok" | "warn" | "bad" | "unknown";
export type CheckCategory = "docker" | "stacks" | "containers" | "resources" | "disk" | "redis" | "postgres" | "backup";

export interface HealthCheck {
  id: string;
  category: CheckCategory;
  title: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface HealthReport {
  generatedAt: number;
  status: "ok" | "warn" | "bad";
  counts: Record<CheckStatus, number>;
  checks: HealthCheck[];
}

export interface PostgresProbe {
  ok: boolean;
  error?: string;
  connections?: number;
  maxConnections?: number;
  dbBytes?: number;
  oldestTxSec?: number;
}

export interface HealthInput {
  now: number;
  role: "server" | "dev";
  docker: { cli: boolean; daemon: boolean; error?: string };
  stacks: StackState[];
  /** Containers de uma execução única (ex.: migrate) não entram na análise de "encerrou". */
  oneShot: string[];
  details: Record<string, ContainerDetail>;
  metrics: MetricsSample | null;
  diskFreeBytes: number | null;
  redis: { container: string; info?: RedisInfo; error?: string } | null;
  postgres: { container: string; probe?: PostgresProbe } | null;
  backup: { enabled: boolean; configured: boolean; requireRecentHours: number; lastSuccessAt: number | null } | null;
}

const GB = 1024 ** 3;
const HOUR = 3_600_000;
const SEVERITY: Record<CheckStatus, number> = { ok: 0, unknown: 0, warn: 1, bad: 2 };

export function analyzeHealth(input: HealthInput): HealthReport {
  const checks: HealthCheck[] = [];
  const add = (c: HealthCheck) => checks.push(c);

  if (!input.docker.cli || !input.docker.daemon) {
    add({
      id: "docker",
      category: "docker",
      title: "Docker",
      status: "bad",
      detail: input.docker.error ?? "O Docker não respondeu",
      hint: "Inicie o Docker (ou o Docker Desktop) no ambiente em que o Command roda.",
    });
    return report(input.now, checks);
  }
  add({ id: "docker", category: "docker", title: "Docker", status: "ok", detail: "Daemon respondendo" });

  for (const s of input.stacks) {
    const map: Record<StackState["status"], [CheckStatus, string]> = {
      up: ["ok", "no ar"],
      starting: ["warn", "iniciando"],
      partial: ["warn", "parcialmente no ar"],
      unhealthy: ["bad", "com container sem saúde"],
      down: ["unknown", "parada"],
    };
    const [status, label] = map[s.status];
    add({ id: `stack:${s.id}`, category: "stacks", title: `Stack ${s.id}`, status, detail: label + (s.mode ? ` (${s.mode})` : "") });
  }

  for (const s of input.stacks) {
    for (const c of Object.values(s.containers)) {
      const d = input.details[c.name];
      if (!d?.exists) continue;
      const title = `Container ${c.name}`;
      const uptime = d.startedAt ? input.now - d.startedAt : null;
      if (d.oomKilled) {
        add({ id: `oom:${c.name}`, category: "containers", title, status: "bad", detail: "Foi encerrado por falta de memória (OOM)", hint: "Aumente o limite de memória do serviço ou investigue vazamento." });
        continue;
      }
      if (d.status === "restarting") {
        add({ id: `restart:${c.name}`, category: "containers", title, status: "bad", detail: "Reiniciando em loop", hint: `Veja os logs: docker logs --tail 50 ${c.name}` });
        continue;
      }
      if ((d.status === "exited" || d.status === "dead") && !input.oneShot.includes(c.name)) {
        add({ id: `exit:${c.name}`, category: "containers", title, status: d.exitCode === 0 ? "warn" : "bad", detail: `Encerrado (código ${d.exitCode ?? "?"})`, hint: `Veja os logs: docker logs --tail 50 ${c.name}` });
        continue;
      }
      if (d.status !== "running") continue;
      if (d.health === "unhealthy") {
        add({ id: `health:${c.name}`, category: "containers", title, status: "bad", detail: `Healthcheck falhando (${d.failingStreak} seguidas)${d.lastHealthOutput ? `: ${d.lastHealthOutput}` : ""}` });
      } else if (d.health === "starting") {
        add({ id: `health:${c.name}`, category: "containers", title, status: "warn", detail: "Healthcheck ainda iniciando" });
      } else if (d.restartCount >= 5 || (d.restartCount > 0 && uptime !== null && uptime < 24 * HOUR)) {
        add({
          id: `restarts:${c.name}`,
          category: "containers",
          title,
          status: d.restartCount >= 5 ? "bad" : "warn",
          detail: `${d.restartCount} reinício(s)${uptime !== null ? `, no ar há ${formatDuration(uptime)}` : ""}`,
          hint: "Reinícios automáticos costumam indicar falha na aplicação: confira os logs.",
        });
      } else {
        add({ id: `health:${c.name}`, category: "containers", title, status: "ok", detail: uptime !== null ? `No ar há ${formatDuration(uptime)}` : "No ar" });
      }
    }
  }

  if (input.metrics) {
    for (const m of Object.values(input.metrics.containers)) {
      if (m.memPercent !== null && m.memPercent >= 85) {
        add({
          id: `mem:${m.name}`,
          category: "resources",
          title: `Memória de ${m.name}`,
          status: m.memPercent >= 95 ? "bad" : "warn",
          detail: `${m.memPercent.toFixed(1)}% do limite (${formatBytes(m.memBytes)} de ${formatBytes(m.memLimit)})`,
        });
      }
      if (m.cpu !== null && m.cpu >= 90) {
        add({ id: `cpu:${m.name}`, category: "resources", title: `CPU de ${m.name}`, status: "warn", detail: `${m.cpu.toFixed(0)}% agora (100% = um núcleo; é uma única amostra)` });
      }
    }
    if (!checks.some((c) => c.category === "resources")) {
      add({ id: "resources", category: "resources", title: "CPU e memória", status: "ok", detail: "Nenhum container perto do limite" });
    }
  } else {
    add({ id: "resources", category: "resources", title: "CPU e memória", status: "unknown", detail: "Sem amostra de métricas" });
  }

  if (input.diskFreeBytes === null) {
    add({ id: "disk", category: "disk", title: "Espaço em disco", status: "unknown", detail: "Não foi possível medir" });
  } else {
    const free = input.diskFreeBytes / GB;
    add({
      id: "disk",
      category: "disk",
      title: "Espaço em disco",
      status: free < 5 ? "bad" : free < 10 ? "warn" : "ok",
      detail: `${free.toFixed(1)} GB livres`,
      hint: free < 10 ? "Limpe imagens e volumes sem uso: docker system df" : undefined,
    });
  }

  if (input.redis) {
    const { info, error, container } = input.redis;
    if (!info) {
      add({ id: "redis", category: "redis", title: "Redis", status: "bad", detail: error ?? "Sem resposta", hint: `Container: ${container}` });
    } else {
      add({ id: "redis", category: "redis", title: "Redis", status: "ok", detail: `v${info.version ?? "?"}, ${info.keys ?? 0} chave(s), ${info.connectedClients ?? "?"} cliente(s)` });
      if (info.usedMemory !== null && info.maxMemory) {
        const ratio = info.usedMemory / info.maxMemory;
        add({
          id: "redis:memory",
          category: "redis",
          title: "Memória do Redis",
          status: ratio >= 0.9 ? "bad" : ratio >= 0.75 ? "warn" : "ok",
          detail: `${formatBytes(info.usedMemory)} de ${formatBytes(info.maxMemory)} (${(ratio * 100).toFixed(0)}%)`,
        });
      } else if (info.usedMemory !== null) {
        add({ id: "redis:memory", category: "redis", title: "Memória do Redis", status: "ok", detail: `${formatBytes(info.usedMemory)} (sem maxmemory definido)` });
      }
      if ((info.evictedKeys ?? 0) > 0) {
        add({ id: "redis:evicted", category: "redis", title: "Chaves removidas por falta de memória", status: "warn", detail: `${info.evictedKeys} chave(s) evictadas desde que o Redis iniciou`, hint: "Se o Redis guarda dados que não podem sumir, aumente maxmemory." });
      }
      if (info.rdbLastBgsaveOk === false) {
        add({ id: "redis:rdb", category: "redis", title: "Persistência do Redis", status: "bad", detail: "O último BGSAVE falhou", hint: "O backup depende desse snapshot. Veja os logs do Redis." });
      }
    }
  }

  if (input.postgres) {
    const { probe, container } = input.postgres;
    if (!probe?.ok) {
      add({ id: "postgres", category: "postgres", title: "Postgres", status: "bad", detail: probe?.error ?? "Sem resposta", hint: `Container: ${container}` });
    } else {
      add({ id: "postgres", category: "postgres", title: "Postgres", status: "ok", detail: `Aceitando conexões, banco com ${formatBytes(probe.dbBytes ?? null)}` });
      if (probe.connections !== undefined && probe.maxConnections) {
        const ratio = probe.connections / probe.maxConnections;
        add({
          id: "postgres:connections",
          category: "postgres",
          title: "Conexões do Postgres",
          status: ratio >= 0.9 ? "bad" : ratio >= 0.75 ? "warn" : "ok",
          detail: `${probe.connections} de ${probe.maxConnections}`,
        });
      }
      if ((probe.oldestTxSec ?? 0) > 600) {
        add({ id: "postgres:tx", category: "postgres", title: "Transação longa", status: "warn", detail: `Há uma transação aberta há ${formatDuration((probe.oldestTxSec ?? 0) * 1000)}`, hint: "Transações paradas seguram locks e impedem o vacuum." });
      }
    }
  }

  const b = input.backup;
  if (b && b.enabled) {
    if (!b.configured) {
      add({ id: "backup", category: "backup", title: "Backup", status: "warn", detail: "Habilitado, mas sem credenciais do R2", hint: "Veja docs/BACKUP.md" });
    } else if (b.lastSuccessAt === null) {
      add({ id: "backup", category: "backup", title: "Backup", status: input.role === "server" ? "bad" : "warn", detail: "Nenhum backup concluído registrado" });
    } else {
      const age = input.now - b.lastSuccessAt;
      const stale = b.requireRecentHours > 0 && age > b.requireRecentHours * HOUR;
      add({ id: "backup", category: "backup", title: "Backup", status: stale ? (input.role === "server" ? "bad" : "warn") : "ok", detail: `Último sucesso há ${formatDuration(age)}` });
    }
  }

  return report(input.now, checks);
}

function report(now: number, checks: HealthCheck[]): HealthReport {
  const counts: Record<CheckStatus, number> = { ok: 0, warn: 0, bad: 0, unknown: 0 };
  for (const c of checks) counts[c.status]++;
  const worst = checks.reduce((acc, c) => Math.max(acc, SEVERITY[c.status]), 0);
  checks.sort((a, b) => SEVERITY[b.status] - SEVERITY[a.status]);
  return { generatedAt: now, status: worst === 2 ? "bad" : worst === 1 ? "warn" : "ok", counts, checks };
}

export function formatDuration(ms: number): string {
  const min = Math.floor(ms / 60000);
  if (min < 1) return "menos de 1 min";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} dias`;
}

const PG_SQL =
  "select (select count(*) from pg_stat_activity), current_setting('max_connections'), pg_database_size(current_database()), " +
  "coalesce((select extract(epoch from now() - min(xact_start))::int from pg_stat_activity where xact_start is not null and pid <> pg_backend_pid()), 0)";
// Mesmas variáveis que o backup usa dentro do container; o SQL vai como parâmetro posicional.
const PG_SCRIPT = 'PGPASSWORD="$POSTGRESQL_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRESQL_USERNAME" -d "$POSTGRESQL_DATABASE" -X -At -F "|" -c "$1"';

export async function probePostgres(exec: Exec, container: string): Promise<PostgresProbe> {
  const res = await exec("docker", ["exec", container, "sh", "-c", PG_SCRIPT, "sh", PG_SQL], { timeoutMs: 20000 });
  if (res.code !== 0) return { ok: false, error: tail(res.stderr || res.stdout, 2) || `código ${res.code}` };
  const [conn, max, bytes, tx] = res.stdout.trim().split("|").map(Number);
  if ([conn, max, bytes, tx].some((n) => n === undefined || !Number.isFinite(n))) return { ok: false, error: `Resposta inesperada: ${res.stdout.trim().slice(0, 120)}` };
  return { ok: true, connections: conn, maxConnections: max, dbBytes: bytes, oldestTxSec: tx };
}

export async function probeRedis(redis: RedisAdmin): Promise<{ container: string; info?: RedisInfo; error?: string }> {
  try {
    return { container: redis.container, info: await redis.info() };
  } catch (e) {
    return { container: redis.container, error: (e as Error).message };
  }
}
