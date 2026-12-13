import { mkdir, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { hostname as osHostname, tmpdir } from "node:os";
import path from "node:path";
import type { Exec, ExecFiles } from "../host/shell";
import type { LockManager } from "../run/locks";
import type { JobStore } from "../store/store";
import type { ContainerState } from "../types";
import { sleep as realSleep, tail } from "../util";
import type { BackupConfig } from "./config";
import { decryptFile, encryptFile, sha256File } from "./crypto";
import type { ObjectStore, StoredObject } from "./objects";
import { TIERS, needsPromotion, planRetention, type SetRef, type Tier } from "./retention";
import { formatId, parseId } from "./time";

const PG_DUMP = 'PGPASSWORD="$POSTGRESQL_PASSWORD" pg_dump -h 127.0.0.1 -U "$POSTGRESQL_USERNAME" -Fc "$POSTGRESQL_DATABASE"';
const PG_GLOBALS = 'PGPASSWORD="$POSTGRESQL_PASSWORD" pg_dumpall -h 127.0.0.1 -U "$POSTGRESQL_USERNAME" --globals-only';
const redisCli = (command: string) => `redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ${command}`;

const DUMP_TIMEOUT_MS = 30 * 60 * 1000;

export interface ArtifactMeta {
  name: string;
  object: string;
  bytes: number;
  storedBytes: number;
  sha256: string;
}

export interface SetManifest {
  version: 1;
  id: string;
  createdAt: string;
  host: string;
  encrypted: boolean;
  artifacts: ArtifactMeta[];
  tool: string;
}

export interface BackupSet extends SetRef {
  objects: StoredObject[];
  bytes: number;
}

export interface BackupRunResult {
  id: string;
  status: "ok" | "failed" | "busy";
  bytes: number;
  promoted: Tier[];
  pruned: string[];
  error?: string;
}

export interface PruneResult {
  kept: BackupSet[];
  removed: { set: BackupSet; reason: string }[];
  dryRun: boolean;
}

export interface VerifyResult {
  ok: boolean;
  set: string;
  checks: { name: string; ok: boolean; detail: string }[];
}

export interface BackupDeps {
  config: BackupConfig;
  objects: ObjectStore;
  exec: Exec;
  execFiles: ExecFiles;
  containers: (names: string[]) => Promise<Record<string, ContainerState>>;
  history: JobStore;
  locks?: LockManager;
  key?: Buffer | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  tmpRoot?: string;
  hostname?: string;
}

async function readHead(file: string, bytes: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString("latin1");
  } finally {
    await handle.close();
  }
}

export class BackupService {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly base: string;

  constructor(private readonly deps: BackupDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? realSleep;
    const prefix = (deps.config.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.base = prefix ? `${prefix}/` : "";
  }

  get config(): BackupConfig {
    return this.deps.config;
  }

  get prefix(): string {
    return this.base.replace(/\/$/, "");
  }

  get encrypting(): boolean {
    return Boolean(this.deps.key);
  }

  private key(tier: Tier, id: string, name: string): string {
    return `${this.base}${tier}/${id}/${name}`;
  }

  private parse(key: string): { tier: Tier; id: string; name: string } | null {
    if (!key.startsWith(this.base)) return null;
    const m = /^(daily|weekly|monthly)\/(\d{8}T\d{6}Z)\/([^/]+)$/.exec(key.slice(this.base.length));
    return m ? { tier: m[1] as Tier, id: m[2]!, name: m[3]! } : null;
  }

  async list(): Promise<BackupSet[]> {
    const objects = await this.deps.objects.list(this.base);
    const groups = new Map<string, BackupSet>();
    for (const obj of objects) {
      const parsed = this.parse(obj.key);
      const createdAt = parsed ? parseId(parsed.id) : null;
      if (!parsed || createdAt === null) continue;
      const ref = `${parsed.tier}/${parsed.id}`;
      const set = groups.get(ref) ?? { tier: parsed.tier, id: parsed.id, createdAt, complete: false, objects: [], bytes: 0 };
      set.objects.push(obj);
      set.bytes += obj.size;
      if (parsed.name === "manifest.json") set.complete = true;
      groups.set(ref, set);
    }
    return [...groups.values()].sort((a, b) => b.createdAt - a.createdAt || a.tier.localeCompare(b.tier));
  }

  private async requireRunning(name: string): Promise<void> {
    const states = await this.deps.containers([name]);
    const c = states[name];
    if (!c?.exists || c.status !== "running") throw new Error(`Container '${name}' não está rodando`);
  }

  private async dumpToFile(container: string, script: string, file: string, label: string, magic?: string): Promise<void> {
    const res = await this.deps.execFiles("docker", ["exec", container, "sh", "-c", script], { stdoutFile: file, timeoutMs: DUMP_TIMEOUT_MS });
    if (res.code !== 0) throw new Error(`${label} falhou${res.timedOut ? " por tempo esgotado" : ""}: ${tail(res.stderr, 5) || `código ${res.code}`}`);
    const { size } = await stat(file);
    if (size === 0) throw new Error(`${label} gerou um arquivo vazio`);
    if (magic && !(await readHead(file, magic.length)).startsWith(magic)) throw new Error(`${label} gerou um arquivo inválido`);
  }

  private async redisSnapshot(container: string, file: string): Promise<void> {
    const text = async (command: string) => {
      const res = await this.deps.exec("docker", ["exec", container, "sh", "-c", redisCli(command)], { timeoutMs: 30000 });
      if (res.code !== 0) throw new Error(`redis-cli ${command} falhou: ${tail(res.stderr || res.stdout, 3)}`);
      return res.stdout.trim();
    };
    const before = Number(await text("LASTSAVE"));
    await text("BGSAVE");
    const deadline = this.now() + 60_000;
    for (;;) {
      if (Number(await text("LASTSAVE")) > before) break;
      if (this.now() >= deadline) throw new Error("BGSAVE do Redis não terminou em 60s");
      await this.sleep(500);
    }
    await this.dumpToFile(container, "cat /data/dump.rdb", file, "Leitura do dump do Redis", "REDIS");
  }

  async run(options: { prune?: boolean; reason?: string } = {}): Promise<BackupRunResult> {
    const startedAt = this.now();
    const id = formatId(startedAt);
    const reason = options.reason ?? "manual";
    const lock = this.deps.locks?.acquire(["backup"], `backup-${id}`);
    if (lock && !lock.ok) return { id, status: "busy", bytes: 0, promoted: [], pruned: [] };

    const dir = await mkdtemp(path.join(this.deps.tmpRoot ?? tmpdir(), "grample-backup-"));
    const uploaded: string[] = [];
    try {
      const { config, key } = this.deps;
      await this.requireRunning(config.postgresContainer);
      if (config.redisContainer) await this.requireRunning(config.redisContainer);

      const plain: { name: string; file: string }[] = [
        { name: "postgres.dump", file: path.join(dir, "postgres.dump") },
        { name: "globals.sql", file: path.join(dir, "globals.sql") },
      ];
      await this.dumpToFile(config.postgresContainer, PG_DUMP, plain[0]!.file, "pg_dump", "PGDMP");
      await this.dumpToFile(config.postgresContainer, PG_GLOBALS, plain[1]!.file, "pg_dumpall");
      if (config.redisContainer) {
        const file = path.join(dir, "redis.rdb");
        await this.redisSnapshot(config.redisContainer, file);
        plain.push({ name: "redis.rdb", file });
      }

      const artifacts: ArtifactMeta[] = [];
      let total = 0;
      for (const item of plain) {
        const bytes = (await stat(item.file)).size;
        const sha256 = await sha256File(item.file);
        let uploadFile = item.file;
        let object = item.name;
        if (key) {
          uploadFile = `${item.file}.enc`;
          object = `${item.name}.enc`;
          await encryptFile(item.file, uploadFile, key);
        }
        const objectKey = this.key("daily", id, object);
        await this.deps.objects.put(objectKey, uploadFile);
        uploaded.push(objectKey);
        const storedBytes = (await stat(uploadFile)).size;
        total += storedBytes;
        artifacts.push({ name: item.name, object, bytes, storedBytes, sha256 });
      }

      const manifest: SetManifest = {
        version: 1,
        id,
        createdAt: new Date(startedAt).toISOString(),
        host: this.deps.hostname ?? osHostname(),
        encrypted: Boolean(key),
        artifacts,
        tool: "grample-command",
      };
      const manifestKey = this.key("daily", id, "manifest.json");
      await this.deps.objects.putText(manifestKey, JSON.stringify(manifest, null, 2));
      uploaded.push(manifestKey);

      const names = [...artifacts.map((a) => a.object), "manifest.json"];
      const existing = await this.list();
      const promoted: Tier[] = [];
      for (const tier of ["weekly", "monthly"] as const) {
        if (!needsPromotion(tier, existing, startedAt, config.timezone)) continue;
        for (const name of names) await this.deps.objects.copy(this.key("daily", id, name), this.key(tier, id, name));
        promoted.push(tier);
      }

      const pruned = options.prune === false ? [] : (await this.prune()).removed.map((r) => `${r.set.tier}/${r.set.id}`);
      this.deps.history.recordBackup({ id, startedAt, finishedAt: this.now(), status: "ok", reason, bytes: total, tiers: ["daily", ...promoted], error: null });
      return { id, status: "ok", bytes: total, promoted, pruned };
    } catch (e) {
      const message = (e as Error).message;
      if (uploaded.length) await this.deps.objects.delete(uploaded).catch(() => undefined);
      this.deps.history.recordBackup({ id, startedAt, finishedAt: this.now(), status: "failed", reason, bytes: 0, tiers: [], error: message });
      return { id, status: "failed", bytes: 0, promoted: [], pruned: [], error: message };
    } finally {
      this.deps.locks?.release(`backup-${id}`);
      await rm(dir, { recursive: true, force: true });
    }
  }

  async prune(options: { dryRun?: boolean } = {}): Promise<PruneResult> {
    const sets = await this.list();
    const plan = planRetention(sets, this.deps.config.retention, this.now(), this.deps.config.timezone);
    const byRef = new Map(sets.map((s) => [`${s.tier}/${s.id}`, s]));
    const removed = plan.remove.map((r) => ({ set: byRef.get(`${r.set.tier}/${r.set.id}`)!, reason: r.reason }));
    const kept = plan.keep.map((s) => byRef.get(`${s.tier}/${s.id}`)!);
    if (!options.dryRun && removed.length > 0) {
      const keys = removed.flatMap((r) => r.set.objects.map((o) => o.key));
      await this.deps.objects.delete(keys);
    }
    return { kept, removed, dryRun: Boolean(options.dryRun) };
  }

  private async resolve(ref?: string): Promise<BackupSet> {
    const sets = (await this.list()).filter((s) => s.complete);
    const found = !ref || ref === "latest" ? sets[0] : sets.find((s) => `${s.tier}/${s.id}` === ref);
    if (!found) throw new Error(ref && ref !== "latest" ? `Backup não encontrado: ${ref}` : "Nenhum backup completo encontrado");
    return found;
  }

  async download(ref: string | undefined, outDir: string, options: { decrypt?: boolean } = {}): Promise<{ set: string; files: string[] }> {
    const set = await this.resolve(ref);
    await mkdir(outDir, { recursive: true });
    const files: string[] = [];
    for (const obj of set.objects) {
      const parsed = this.parse(obj.key)!;
      const target = path.join(outDir, parsed.name);
      await this.deps.objects.get(obj.key, target);
      if (parsed.name.endsWith(".enc") && options.decrypt !== false) {
        if (!this.deps.key) throw new Error("Backup criptografado: defina BACKUP_ENCRYPTION_KEY");
        const plain = target.slice(0, -".enc".length);
        await decryptFile(target, plain, this.deps.key);
        await rm(target, { force: true });
        files.push(plain);
      } else {
        files.push(target);
      }
    }
    return { set: `${set.tier}/${set.id}`, files };
  }

  async verify(ref?: string): Promise<VerifyResult> {
    const set = await this.resolve(ref);
    const dir = await mkdtemp(path.join(this.deps.tmpRoot ?? tmpdir(), "grample-verify-"));
    const checks: VerifyResult["checks"] = [];
    try {
      const { files } = await this.download(`${set.tier}/${set.id}`, dir);
      const manifestFile = files.find((f) => path.basename(f) === "manifest.json");
      if (!manifestFile) throw new Error("manifest.json ausente");
      const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as SetManifest;
      for (const art of manifest.artifacts) {
        const file = path.join(dir, art.name);
        const ok = (await sha256File(file)) === art.sha256;
        checks.push({ name: `${art.name} sha256`, ok, detail: ok ? "confere" : "diverge do manifesto" });
      }
      const dump = path.join(dir, "postgres.dump");
      const listing = await this.deps.execFiles("docker", ["exec", "-i", this.deps.config.postgresContainer, "sh", "-c", "pg_restore -l"], {
        stdinFile: dump,
        stdoutFile: path.join(dir, "toc.txt"),
        timeoutMs: 120000,
      });
      if (listing.code !== 0) {
        checks.push({ name: "pg_restore -l", ok: false, detail: tail(listing.stderr, 3) || `código ${listing.code}` });
      } else {
        const entries = (await readFile(path.join(dir, "toc.txt"), "utf8")).split(/\r?\n/).filter((l) => l && !l.startsWith(";")).length;
        checks.push({ name: "pg_restore -l", ok: entries > 0, detail: `${entries} entradas no índice` });
      }
    } catch (e) {
      checks.push({ name: "verificação", ok: false, detail: (e as Error).message });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return { ok: checks.length > 0 && checks.every((c) => c.ok), set: `${set.tier}/${set.id}`, checks };
  }
}

export { TIERS };
