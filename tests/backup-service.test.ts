import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { backupConfigSchema } from "../src/engine/backup/config";
import { MemoryStore } from "../src/engine/backup/objects";
import { BackupService, type SetManifest } from "../src/engine/backup/service";
import type { Exec, ExecFiles } from "../src/engine/host/shell";
import { LockManager } from "../src/engine/run/locks";
import { JobStore } from "../src/engine/store/store";
import type { ContainerState } from "../src/engine/types";

const root = mkdtempSync(path.join(tmpdir(), "gcmd-backup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-04T06:00:00Z");

interface Harness {
  service: BackupService;
  store: MemoryStore;
  history: JobStore;
  locks: LockManager;
  behavior: { failPgDump: boolean; badMagic: boolean; stopped: Set<string>; bgsaveWorks: boolean; lastsave: number; failRestoreList: boolean };
  calls: string[];
  clock: { now: number };
  tmp: string;
}

function harness(options: { redis?: boolean; key?: Buffer | null; prefix?: string; config?: Record<string, unknown> } = {}): Harness {
  const tmp = mkdtempSync(path.join(root, "t-"));
  const store = new MemoryStore();
  const history = new JobStore();
  const locks = new LockManager();
  const clock = { now: START };
  const calls: string[] = [];
  const behavior = { failPgDump: false, badMagic: false, stopped: new Set<string>(), bgsaveWorks: true, lastsave: 1000, failRestoreList: false };

  const execFiles: ExecFiles = async (_cmd, args, opts) => {
    const script = args[args.length - 1]!;
    calls.push(script);
    if (opts?.stdinFile && script === "pg_restore -l") {
      if (behavior.failRestoreList) return { code: 1, stderr: "pg_restore: error", timedOut: false };
      writeFileSync(opts.stdoutFile!, "; archive header\n1; 2615 2200 SCHEMA public postgres\n2; 1259 16384 TABLE public users app\n");
      return { code: 0, stderr: "", timedOut: false };
    }
    if (script.includes("pg_dumpall")) {
      writeFileSync(opts!.stdoutFile!, "CREATE ROLE app_user;\n");
    } else if (script.includes("pg_dump ")) {
      if (behavior.failPgDump) return { code: 1, stderr: "pg_dump: connection refused", timedOut: false };
      writeFileSync(opts!.stdoutFile!, Buffer.concat([Buffer.from(behavior.badMagic ? "XXXXX" : "PGDMP"), randomBytes(2048)]));
    } else if (script.startsWith("cat /data/dump.rdb")) {
      writeFileSync(opts!.stdoutFile!, Buffer.concat([Buffer.from("REDIS0011"), randomBytes(512)]));
    }
    return { code: 0, stderr: "", timedOut: false };
  };
  const exec: Exec = async (_cmd, args) => {
    const script = args[args.length - 1]!;
    calls.push(script);
    let stdout = "";
    if (script.includes("LASTSAVE")) stdout = String(behavior.lastsave);
    else if (script.includes("BGSAVE")) {
      if (behavior.bgsaveWorks) behavior.lastsave += 1;
      stdout = "Background saving started";
    }
    return { code: 0, stdout, stderr: "", timedOut: false, durationMs: 1 };
  };
  const containers = async (names: string[]) =>
    Object.fromEntries(
      names.map((n) => [
        n,
        { name: n, exists: true, status: behavior.stopped.has(n) ? "exited" : "running", health: null, exitCode: 0, configFiles: [], image: null } as ContainerState,
      ]),
    );

  const service = new BackupService({
    config: backupConfigSchema.parse({ prefix: options.prefix ?? "", redisContainer: options.redis === false ? null : "grample-redis", ...options.config }),
    objects: store,
    exec,
    execFiles,
    containers,
    history,
    locks,
    key: options.key ?? null,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    tmpRoot: tmp,
    hostname: "vps-teste",
  });
  return { service, store, history, locks, behavior, calls, clock, tmp };
}

const keysOf = (h: Harness, prefix = "") => [...h.store.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
const refs = async (h: Harness, tier: string) => (await h.service.list()).filter((s) => s.tier === tier);

describe("backup: execução", () => {
  it("gera, envia e registra um conjunto completo", async () => {
    const h = harness();
    const res = await h.service.run({ reason: "teste" });
    expect(res.status).toBe("ok");
    expect(res.id).toBe("20261204T060000Z");
    expect(keysOf(h, "daily/")).toEqual([
      "daily/20261204T060000Z/globals.sql",
      "daily/20261204T060000Z/manifest.json",
      "daily/20261204T060000Z/postgres.dump",
      "daily/20261204T060000Z/redis.rdb",
    ]);
    const manifest = JSON.parse(h.store.objects.get("daily/20261204T060000Z/manifest.json")!.toString()) as SetManifest;
    expect(manifest).toMatchObject({ version: 1, id: res.id, host: "vps-teste", encrypted: false, tool: "grample-command" });
    expect(manifest.artifacts.map((a) => a.name)).toEqual(["postgres.dump", "globals.sql", "redis.rdb"]);
    expect(manifest.artifacts[0]!.bytes).toBe(h.store.objects.get("daily/20261204T060000Z/postgres.dump")!.length);
    expect(h.history.lastSuccessfulBackup()).toMatchObject({ id: res.id, status: "ok", reason: "teste", tiers: ["daily", "weekly", "monthly"] });
    expect(readdirSync(h.tmp)).toEqual([]);
  });

  it("promove para semanal e mensal no primeiro backup de cada período", async () => {
    const h = harness();
    expect((await h.service.run()).promoted).toEqual(["weekly", "monthly"]);
    h.clock.now += DAY;
    expect((await h.service.run()).promoted).toEqual([]);
    h.clock.now = Date.parse("2026-12-07T06:00:00Z");
    expect((await h.service.run()).promoted).toEqual(["weekly"]);
    h.clock.now = Date.parse("2027-01-01T06:00:00Z");
    expect((await h.service.run()).promoted).toEqual(["weekly", "monthly"]);
    const weekly = keysOf(h, "weekly/");
    expect(weekly.filter((k) => k.endsWith("manifest.json")).map((k) => k.split("/")[1])).toEqual(["20261204T060000Z", "20261207T060000Z", "20270101T060000Z"]);
    expect(weekly.filter((k) => k.endsWith("postgres.dump"))).toHaveLength(3);
    const monthly = keysOf(h, "monthly/").filter((k) => k.endsWith("manifest.json"));
    expect(monthly).toEqual(["monthly/20261204T060000Z/manifest.json", "monthly/20270101T060000Z/manifest.json"]);
  });

  it("40 dias de backups diários: 7 diários, 4 semanais e 2 mensais", async () => {
    const h = harness();
    for (let i = 0; i < 40; i++) {
      await h.service.run();
      h.clock.now += DAY;
    }
    expect(await refs(h, "daily")).toHaveLength(7);
    expect(await refs(h, "weekly")).toHaveLength(4);
    expect(await refs(h, "monthly")).toHaveLength(2);
    const daily = (await refs(h, "daily")).map((s) => s.id).sort();
    expect(daily[daily.length - 1]).toBe("20270112T060000Z");
    expect((await h.service.list()).every((s) => s.complete)).toBe(true);
  });

  it("mês inteiro mais um ano: mensal respeita os 12 meses", async () => {
    const h = harness({ config: { retention: { daily: 1, weekly: 1, monthly: 12 } } });
    for (let m = 0; m < 15; m++) {
      h.clock.now = Date.UTC(2026, 9 + m, 5, 6, 0, 0);
      await h.service.run();
    }
    expect(await refs(h, "monthly")).toHaveLength(12);
    expect(await refs(h, "daily")).toHaveLength(1);
  });

  it("falha do pg_dump: nada é enviado, nada é podado e o erro é registrado", async () => {
    const h = harness();
    await h.service.run();
    const before = keysOf(h);
    h.clock.now += DAY;
    h.behavior.failPgDump = true;
    const res = await h.service.run();
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/pg_dump falhou: pg_dump: connection refused/);
    expect(keysOf(h)).toEqual(before);
    expect(h.history.listBackups(5)[0]).toMatchObject({ status: "failed" });
    expect(h.history.lastSuccessfulBackup()!.id).toBe("20261204T060000Z");
    expect(readdirSync(h.tmp)).toEqual([]);
  });

  it("dump inválido (sem cabeçalho PGDMP) é rejeitado", async () => {
    const h = harness();
    h.behavior.badMagic = true;
    const res = await h.service.run();
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/arquivo inválido/);
    expect(keysOf(h)).toEqual([]);
  });

  it("container parado impede o backup", async () => {
    const h = harness();
    h.behavior.stopped.add("grample-postgres");
    const res = await h.service.run();
    expect(res.error).toBe("Container 'grample-postgres' não está rodando");
    const r2 = harness();
    r2.behavior.stopped.add("grample-redis");
    expect((await r2.service.run()).error).toMatch(/grample-redis/);
  });

  it("falha no meio do envio remove o que já foi enviado", async () => {
    const h = harness();
    const original = h.store.put.bind(h.store);
    let calls = 0;
    h.store.put = async (key, file) => {
      calls += 1;
      if (calls === 2) throw new Error("conexão perdida");
      return original(key, file);
    };
    const res = await h.service.run();
    expect(res.status).toBe("failed");
    expect(res.error).toBe("conexão perdida");
    expect(keysOf(h)).toEqual([]);
  });

  it("BGSAVE que não termina falha por tempo esgotado", async () => {
    const h = harness();
    h.behavior.bgsaveWorks = false;
    const res = await h.service.run();
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/BGSAVE do Redis não terminou/);
  });

  it("sem Redis configurado gera só Postgres", async () => {
    const h = harness({ redis: false });
    await h.service.run();
    expect(keysOf(h, "daily/").map((k) => path.basename(k))).toEqual(["globals.sql", "manifest.json", "postgres.dump"]);
    expect(h.calls.some((c) => c.includes("BGSAVE"))).toBe(false);
  });

  it("devolve 'busy' quando já há um backup em andamento", async () => {
    const h = harness();
    h.locks.acquire(["backup"], "outro");
    expect((await h.service.run()).status).toBe("busy");
    expect(keysOf(h)).toEqual([]);
  });

  it("usa o prefixo configurado nas chaves", async () => {
    const h = harness({ prefix: "/grample/" });
    await h.service.run();
    expect(keysOf(h).every((k) => k.startsWith("grample/"))).toBe(true);
    expect(await h.service.list()).toHaveLength(3);
  });

  it("executa sem poda quando pedido", async () => {
    const h = harness({ config: { retention: { daily: 1, weekly: 1, monthly: 1 } } });
    for (let i = 0; i < 3; i++) {
      await h.service.run({ prune: false });
      h.clock.now += DAY;
    }
    expect(await refs(h, "daily")).toHaveLength(3);
  });
});

describe("backup: listagem e poda", () => {
  it("ignora chaves estranhas e marca conjuntos incompletos", async () => {
    const h = harness();
    await h.service.run();
    await h.store.putText("outro/arquivo.txt", "x");
    await h.store.putText("daily/lixo/x.bin", "x");
    await h.store.putText("daily/20261201T060000Z/postgres.dump", "parcial");
    const sets = await h.service.list();
    expect(sets.find((s) => s.id === "20261201T060000Z")).toMatchObject({ complete: false, tier: "daily" });
    expect(sets.find((s) => s.id === "20261204T060000Z" && s.tier === "daily")?.complete).toBe(true);
    expect(sets.some((s) => s.id === "lixo")).toBe(false);
  });

  it("poda remove incompleto antigo e nunca toca em chaves desconhecidas", async () => {
    const h = harness();
    await h.service.run();
    await h.store.putText("outro/arquivo.txt", "x");
    await h.store.putText("daily/20261201T060000Z/postgres.dump", "parcial");
    const dry = await h.service.prune({ dryRun: true });
    expect(dry.removed.map((r) => r.reason)).toEqual(["incompleto"]);
    expect(h.store.objects.has("daily/20261201T060000Z/postgres.dump")).toBe(true);
    await h.service.prune();
    expect(h.store.objects.has("daily/20261201T060000Z/postgres.dump")).toBe(false);
    expect(h.store.objects.has("outro/arquivo.txt")).toBe(true);
  });
});

describe("backup: criptografia, download e verificação", () => {
  const key = randomBytes(32);

  it("envia criptografado e baixa descriptografado", async () => {
    const h = harness({ key });
    const res = await h.service.run();
    expect(res.status).toBe("ok");
    const keys = keysOf(h, "daily/");
    expect(keys.filter((k) => k.endsWith(".enc"))).toHaveLength(3);
    expect(h.store.objects.get("daily/20261204T060000Z/postgres.dump.enc")!.subarray(0, 4).toString()).toBe("GBK1");
    const manifest = JSON.parse(h.store.objects.get("daily/20261204T060000Z/manifest.json")!.toString()) as SetManifest;
    expect(manifest.encrypted).toBe(true);
    expect(manifest.artifacts[0]).toMatchObject({ name: "postgres.dump", object: "postgres.dump.enc" });
    const out = path.join(h.tmp, "dl");
    const dl = await h.service.download("latest", out);
    expect(dl.files.map((f) => path.basename(f)).sort()).toEqual(["globals.sql", "manifest.json", "postgres.dump", "redis.rdb"]);
    expect(readFileSync(path.join(out, "postgres.dump")).subarray(0, 5).toString()).toBe("PGDMP");
  });

  it("não baixa conjunto criptografado sem a chave", async () => {
    const h = harness({ key });
    await h.service.run();
    const plain = harness({ key: null });
    for (const [k, v] of h.store.objects) plain.store.objects.set(k, v);
    await expect(plain.service.download("latest", path.join(plain.tmp, "dl"))).rejects.toThrow(/BACKUP_ENCRYPTION_KEY/);
  });

  it("verify confere hashes e o índice do pg_restore", async () => {
    const h = harness({ key });
    await h.service.run();
    const res = await h.service.verify();
    expect(res).toMatchObject({ ok: true, set: "daily/20261204T060000Z" });
    expect(res.checks.map((c) => c.name)).toEqual(["postgres.dump sha256", "globals.sql sha256", "redis.rdb sha256", "pg_restore -l"]);
    expect(res.checks.at(-1)!.detail).toBe("2 entradas no índice");
  });

  it("verify detecta objeto adulterado e falha do pg_restore", async () => {
    const h = harness();
    await h.service.run();
    const k = "daily/20261204T060000Z/globals.sql";
    h.store.objects.set(k, Buffer.from("adulterado"));
    const tampered = await h.service.verify("daily/20261204T060000Z");
    expect(tampered.ok).toBe(false);
    expect(tampered.checks.find((c) => c.name === "globals.sql sha256")).toMatchObject({ ok: false, detail: "diverge do manifesto" });

    const h2 = harness();
    await h2.service.run();
    h2.behavior.failRestoreList = true;
    const bad = await h2.service.verify();
    expect(bad.ok).toBe(false);
    expect(bad.checks.at(-1)).toMatchObject({ name: "pg_restore -l", ok: false });
  });

  it("verify e download sem backups ou com referência inexistente", async () => {
    const h = harness();
    await expect(h.service.verify()).rejects.toThrow(/Nenhum backup completo/);
    await h.service.run();
    await expect(h.service.download("daily/20200101T000000Z", path.join(h.tmp, "x"))).rejects.toThrow(/não encontrado/);
  });
});
