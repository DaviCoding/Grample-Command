import { describe, expect, it } from "vitest";
import type { Exec, RunResult } from "../src/engine/host/shell";
import { analyzeHealth, probePostgres, type HealthInput } from "../src/engine/observe/health";
import { inspectDetails, type ContainerDetail } from "../src/engine/observe/inspect";
import { MetricsService, parseStats } from "../src/engine/observe/metrics";
import { formatBytes, parseBytes, parsePair, parsePercent } from "../src/engine/observe/units";
import type { StackState } from "../src/engine/types";

const res = (o: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...o });

describe("unidades", () => {
  it("converte tamanhos do docker stats", () => {
    expect(parseBytes("20MiB")).toBe(20 * 1024 ** 2);
    expect(parseBytes("1.5kB")).toBe(1500);
    expect(parseBytes("0B")).toBe(0);
    expect(parseBytes("--")).toBeNull();
    expect(parseBytes("12 furlongs")).toBeNull();
    expect(parsePercent("12.5%")).toBe(12.5);
    expect(parsePercent("--")).toBeNull();
    expect(parsePair("1kB / 2MB")).toEqual([1000, 2_000_000]);
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(null)).toBe("—");
  });
});

const line = (name: string, cpu = "1.00%", mem = "10MiB / 1GiB", pct = "1.00%") =>
  JSON.stringify({ Name: name, CPUPerc: cpu, MemUsage: mem, MemPerc: pct, NetIO: "1kB / 2kB", BlockIO: "0B / 4kB", PIDs: "7" });

describe("docker stats", () => {
  it("interpreta linhas JSON e ignora lixo", () => {
    const out = parseStats(`${line("grample-redis")}\nlixo\n${line("outro", "--", "--", "--")}\n{quebrado`);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ name: "grample-redis", cpu: 1, memBytes: 10 * 1024 ** 2, memLimit: 1024 ** 3, netRx: 1000, blockWrite: 4000, pids: 7 });
    expect(out[1]).toMatchObject({ cpu: null, memBytes: null });
  });

  it("MetricsService filtra containers, limita a frequência e respeita since/limit", async () => {
    let clock = 1000;
    let calls = 0;
    const exec: Exec = async () => {
      calls++;
      return res({ stdout: [line("grample-redis"), line("de-outro-projeto")].join("\n") });
    };
    const m = new MetricsService({ exec, names: () => ["grample-redis"], diskFree: () => 42, now: () => clock, minIntervalMs: 4000, capacity: 3 });
    await m.refresh();
    await m.refresh();
    expect(calls).toBe(1);
    expect(Object.keys(m.latest()!.containers)).toEqual(["grample-redis"]);
    expect(m.latest()!.diskFreeBytes).toBe(42);
    for (let i = 0; i < 4; i++) {
      clock += 5000;
      await m.refresh();
    }
    expect(m.history()).toHaveLength(3);
    expect(m.history({ since: m.history()[1]!.ts })).toHaveLength(1);
    expect(m.history({ limit: 2 })).toHaveLength(2);
  });

  it("compartilha a coleta entre chamadas simultâneas", async () => {
    let calls = 0;
    const exec: Exec = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return res({ stdout: line("a") });
    };
    const m = new MetricsService({ exec, names: () => ["a"], diskFree: () => null });
    await Promise.all([m.refresh(), m.refresh(), m.refresh()]);
    expect(calls).toBe(1);
  });

  it("erro do docker não lança: fica em lastError e mantém o histórico", async () => {
    let clock = 1000;
    let fail = false;
    const exec: Exec = async () => (fail ? res({ code: 1, stderr: "daemon fora\n" }) : res({ stdout: line("a") }));
    const m = new MetricsService({ exec, names: () => ["a"], diskFree: () => null, now: () => clock });
    await m.refresh();
    fail = true;
    clock += 10_000;
    await m.refresh();
    expect(m.lastError).toBe("daemon fora");
    expect(m.history()).toHaveLength(1);
  });
});

describe("docker inspect", () => {
  it("lê reinícios, OOM, saúde e início; ausentes ficam como missing", async () => {
    const item = { Name: "/grample-node", RestartCount: 4, State: { Status: "running", OOMKilled: true, ExitCode: 137, StartedAt: "2026-12-08T10:00:00Z", Health: { Status: "unhealthy", FailingStreak: 3, Log: [{ Output: "boom\n" }] } } };
    let seen: string[] = [];
    const exec: Exec = async (_c, args) => {
      seen = args;
      return res({ code: 1, stdout: JSON.stringify([item]) });
    };
    const d = await inspectDetails(exec, ["grample-node", "fantasma"]);
    expect(seen).toContain("--type");
    expect(d["grample-node"]).toMatchObject({ exists: true, restartCount: 4, oomKilled: true, health: "unhealthy", failingStreak: 3, lastHealthOutput: "boom" });
    expect(d["grample-node"]!.startedAt).toBe(Date.parse("2026-12-08T10:00:00Z"));
    expect(d.fantasma!.exists).toBe(false);
  });

  it("saída inválida não derruba", async () => {
    const d = await inspectDetails(async () => res({ stdout: "nao é json" }), ["a"]);
    expect(d.a!.exists).toBe(false);
  });
});

const NOW = Date.parse("2026-12-08T12:00:00Z");
const detail = (name: string, o: Partial<ContainerDetail> = {}): ContainerDetail => ({ name, exists: true, status: "running", health: "healthy", restartCount: 0, oomKilled: false, exitCode: 0, startedAt: NOW - 3 * 86_400_000, failingStreak: 0, lastHealthOutput: null, ...o });
const stack = (id: string, status: StackState["status"], names: string[]): StackState => ({
  id,
  status,
  healthy: status === "up",
  mode: "dev",
  containers: Object.fromEntries(names.map((n) => [n, { name: n, exists: true, status: "running", health: null, exitCode: null, configFiles: [], image: null }])),
});

function input(o: Partial<HealthInput> = {}): HealthInput {
  return {
    now: NOW,
    role: "dev",
    docker: { cli: true, daemon: true },
    stacks: [stack("infra", "up", ["grample-redis"])],
    oneShot: [],
    details: { "grample-redis": detail("grample-redis") },
    metrics: null,
    diskFreeBytes: 50 * 1024 ** 3,
    redis: null,
    postgres: null,
    backup: null,
    ...o,
  };
}
const find = (r: ReturnType<typeof analyzeHealth>, id: string) => r.checks.find((c) => c.id === id);

describe("analyzeHealth", () => {
  it("tudo saudável resulta em ok", () => {
    const r = analyzeHealth(input());
    expect(r.status).toBe("ok");
    expect(r.counts.bad + r.counts.warn).toBe(0);
  });

  it("sem Docker, só reporta o Docker", () => {
    const r = analyzeHealth(input({ docker: { cli: true, daemon: false, error: "daemon parado" } }));
    expect(r.status).toBe("bad");
    expect(r.checks).toHaveLength(1);
  });

  it("detecta OOM, loop de reinício, unhealthy e reinícios recentes", () => {
    const r = analyzeHealth(
      input({
        stacks: [stack("backend", "unhealthy", ["a", "b", "c", "d"])],
        details: {
          a: detail("a", { oomKilled: true }),
          b: detail("b", { status: "restarting" }),
          c: detail("c", { health: "unhealthy", failingStreak: 4, lastHealthOutput: "conexão recusada" }),
          d: detail("d", { restartCount: 2, startedAt: NOW - 3_600_000 }),
        },
      }),
    );
    expect(find(r, "oom:a")?.status).toBe("bad");
    expect(find(r, "restart:b")?.status).toBe("bad");
    expect(find(r, "health:c")?.detail).toContain("conexão recusada");
    expect(find(r, "restarts:d")?.status).toBe("warn");
    expect(r.status).toBe("bad");
    expect(r.checks[0]!.status).toBe("bad"); // piores primeiro
  });

  it("container de execução única encerrado (migrate) não é problema", () => {
    const r = analyzeHealth(input({ oneShot: ["migrate"], stacks: [stack("backend", "up", ["migrate"])], details: { migrate: detail("migrate", { status: "exited", exitCode: 0 }) } }));
    expect(find(r, "exit:migrate")).toBeUndefined();
  });

  it("memória e CPU altas, disco baixo", () => {
    const sample = { ts: NOW, diskFreeBytes: null, containers: { x: { name: "x", cpu: 95, memBytes: 960, memLimit: 1000, memPercent: 96, netRx: null, netTx: null, blockRead: null, blockWrite: null, pids: 1 } } };
    const r = analyzeHealth(input({ metrics: sample, diskFreeBytes: 3 * 1024 ** 3 }));
    expect(find(r, "mem:x")?.status).toBe("bad");
    expect(find(r, "cpu:x")?.status).toBe("warn");
    expect(find(r, "disk")?.status).toBe("bad");
    expect(analyzeHealth(input({ diskFreeBytes: 8 * 1024 ** 3 })).checks.find((c) => c.id === "disk")?.status).toBe("warn");
  });

  it("Redis: erro, memória perto do limite, evictions e BGSAVE falho", () => {
    const base = { version: "7", uptimeSec: 1, usedMemory: 95, maxMemory: 100, maxMemoryPolicy: "noeviction", connectedClients: 1, evictedKeys: 5, rdbLastBgsaveOk: false, keys: 1 };
    const r = analyzeHealth(input({ redis: { container: "r", info: base } }));
    expect(find(r, "redis:memory")?.status).toBe("bad");
    expect(find(r, "redis:evicted")?.status).toBe("warn");
    expect(find(r, "redis:rdb")?.status).toBe("bad");
    expect(find(analyzeHealth(input({ redis: { container: "r", error: "NOAUTH" } })), "redis")?.detail).toBe("NOAUTH");
  });

  it("Postgres: conexões e transação longa", () => {
    const r = analyzeHealth(input({ postgres: { container: "p", probe: { ok: true, connections: 80, maxConnections: 100, dbBytes: 1024 ** 3, oldestTxSec: 1200 } } }));
    expect(find(r, "postgres:connections")?.status).toBe("warn");
    expect(find(r, "postgres:tx")?.status).toBe("warn");
    expect(find(analyzeHealth(input({ postgres: { container: "p", probe: { ok: false, error: "recusou" } } })), "postgres")?.status).toBe("bad");
  });

  it("backup: severidade depende do papel", () => {
    const stale = { enabled: true, configured: true, requireRecentHours: 26, lastSuccessAt: NOW - 40 * 3_600_000 };
    expect(find(analyzeHealth(input({ backup: stale })), "backup")?.status).toBe("warn");
    expect(find(analyzeHealth(input({ role: "server", backup: stale })), "backup")?.status).toBe("bad");
    expect(find(analyzeHealth(input({ backup: { ...stale, lastSuccessAt: NOW - 3_600_000 } })), "backup")?.status).toBe("ok");
    expect(find(analyzeHealth(input({ backup: { ...stale, configured: false } })), "backup")?.status).toBe("warn");
    expect(find(analyzeHealth(input({ backup: { ...stale, enabled: false } })), "backup")).toBeUndefined();
  });
});

describe("probePostgres", () => {
  it("lê a linha de resultado e passa o SQL como parâmetro posicional", async () => {
    let args: string[] = [];
    const p = await probePostgres(async (_c, a) => {
      args = a;
      return res({ stdout: "5|100|8123456|0\n" });
    }, "grample-postgres");
    expect(p).toEqual({ ok: true, connections: 5, maxConnections: 100, dbBytes: 8123456, oldestTxSec: 0 });
    expect(args.slice(0, 5)).toEqual(["exec", "grample-postgres", "sh", "-c", expect.stringContaining('PGPASSWORD="$POSTGRESQL_PASSWORD"')]);
    expect(args[6]).toContain("pg_stat_activity");
  });

  it("falha e resposta estranha viram ok:false", async () => {
    expect((await probePostgres(async () => res({ code: 2, stderr: "FATAL: senha\n" }), "p")).error).toBe("FATAL: senha");
    expect((await probePostgres(async () => res({ stdout: "oi" }), "p")).ok).toBe(false);
  });
});
