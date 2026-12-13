import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync as Db } from "node:sqlite";

export type JobStatus = "running" | "ok" | "failed" | "blocked" | "locked" | "interrupted";
export type StepStatus = "pending" | "running" | "ok" | "failed" | "skipped" | "interrupted";

export interface JobRow {
  id: string;
  action: string;
  targets: string[];
  mode: string;
  profile: string;
  status: JobStatus;
  startedAt: number;
  finishedAt: number | null;
  summary: string | null;
}

export interface StepRow {
  jobId: string;
  id: string;
  idx: number;
  stack: string;
  kind: string;
  label: string;
  status: StepStatus;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  log: string | null;
}

export interface AuditRow {
  id: number;
  ts: number;
  actor: string;
  event: string;
  detail: string;
}

const SCHEMA = `
create table if not exists jobs (
  id text primary key,
  action text not null,
  targets text not null,
  mode text not null,
  profile text not null,
  status text not null,
  started_at integer not null,
  finished_at integer,
  summary text
);
create table if not exists steps (
  job_id text not null,
  id text not null,
  idx integer not null,
  stack text not null,
  kind text not null,
  label text not null,
  status text not null,
  started_at integer,
  finished_at integer,
  error text,
  log text,
  primary key (job_id, id)
);
create table if not exists backups (
  id text primary key,
  started_at integer not null,
  finished_at integer not null,
  status text not null,
  reason text not null,
  bytes integer not null,
  tiers text not null,
  error text
);
create table if not exists kv (
  key text primary key,
  value text not null
);
create table if not exists audit (
  id integer primary key autoincrement,
  ts integer not null,
  actor text not null,
  event text not null,
  detail text not null
);
`;

export interface BackupRow {
  id: string;
  startedAt: number;
  finishedAt: number;
  status: "ok" | "failed";
  reason: string;
  bytes: number;
  tiers: string[];
  error: string | null;
}

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const LOG_LIMIT = 20000;

type Row = Record<string, unknown>;

export class JobStore {
  private readonly db: Db;

  constructor(file = ":memory:") {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    this.interruptRunning();
  }

  close(): void {
    this.db.close();
  }

  private interruptRunning(): void {
    this.db.prepare("update jobs set status = 'interrupted', finished_at = ? where status = 'running'").run(Date.now());
    this.db.prepare("update steps set status = 'interrupted' where status in ('running','pending') and job_id in (select id from jobs where status = 'interrupted')").run();
  }

  createJob(job: { id: string; action: string; targets: string[]; mode: string; profile: string; startedAt: number; status?: JobStatus }): void {
    this.db
      .prepare("insert into jobs (id, action, targets, mode, profile, status, started_at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(job.id, job.action, JSON.stringify(job.targets), job.mode, job.profile, job.status ?? "running", job.startedAt);
  }

  finishJob(id: string, status: JobStatus, finishedAt: number, summary?: unknown): void {
    this.db
      .prepare("update jobs set status = ?, finished_at = ?, summary = ? where id = ?")
      .run(status, finishedAt, summary === undefined ? null : JSON.stringify(summary), id);
  }

  addStep(step: { jobId: string; id: string; idx: number; stack: string; kind: string; label: string }): void {
    this.db
      .prepare("insert into steps (job_id, id, idx, stack, kind, label, status) values (?, ?, ?, ?, ?, ?, 'pending')")
      .run(step.jobId, step.id, step.idx, step.stack, step.kind, step.label);
  }

  startStep(jobId: string, id: string, at: number): void {
    this.db.prepare("update steps set status = 'running', started_at = ? where job_id = ? and id = ?").run(at, jobId, id);
  }

  finishStep(jobId: string, id: string, status: StepStatus, at: number, extra: { error?: string; log?: string } = {}): void {
    const log = extra.log && extra.log.length > LOG_LIMIT ? extra.log.slice(extra.log.length - LOG_LIMIT) : (extra.log ?? null);
    this.db
      .prepare("update steps set status = ?, finished_at = ?, error = ?, log = ? where job_id = ? and id = ?")
      .run(status, at, extra.error ?? null, log, jobId, id);
  }

  getJob(id: string): (JobRow & { steps: StepRow[] }) | null {
    const row = this.db.prepare("select * from jobs where id = ?").get(id) as Row | undefined;
    if (!row) return null;
    return { ...this.toJob(row), steps: this.steps(id) };
  }

  listJobs(limit = 20): JobRow[] {
    const rows = this.db.prepare("select * from jobs order by started_at desc, rowid desc limit ?").all(limit) as Row[];
    return rows.map((r) => this.toJob(r));
  }

  getKv(key: string): unknown | null {
    const r = this.db.prepare("select value from kv where key = ?").get(key) as Row | undefined;
    return r ? (JSON.parse(String(r.value)) as unknown) : null;
  }

  setKv(key: string, value: unknown): void {
    this.db.prepare("insert or replace into kv (key, value) values (?, ?)").run(key, JSON.stringify(value));
  }

  deleteKv(key: string): void {
    this.db.prepare("delete from kv where key = ?").run(key);
  }

  audit(entry: { ts: number; actor: string; event: string; detail: unknown }): void {
    this.db
      .prepare("insert into audit (ts, actor, event, detail) values (?, ?, ?, ?)")
      .run(entry.ts, entry.actor, entry.event, JSON.stringify(entry.detail));
  }

  listAudit(limit = 50): AuditRow[] {
    return this.db.prepare("select * from audit order by id desc limit ?").all(limit) as unknown as AuditRow[];
  }

  recordBackup(row: BackupRow): void {
    this.db
      .prepare("insert or replace into backups (id, started_at, finished_at, status, reason, bytes, tiers, error) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.startedAt, row.finishedAt, row.status, row.reason, row.bytes, JSON.stringify(row.tiers), row.error);
  }

  lastSuccessfulBackup(): BackupRow | null {
    const r = this.db.prepare("select * from backups where status = 'ok' order by finished_at desc limit 1").get() as Row | undefined;
    return r ? this.toBackup(r) : null;
  }

  listBackups(limit = 20): BackupRow[] {
    const rows = this.db.prepare("select * from backups order by started_at desc limit ?").all(limit) as Row[];
    return rows.map((r) => this.toBackup(r));
  }

  private toBackup(r: Row): BackupRow {
    return {
      id: String(r.id),
      startedAt: Number(r.started_at),
      finishedAt: Number(r.finished_at),
      status: r.status as "ok" | "failed",
      reason: String(r.reason),
      bytes: Number(r.bytes),
      tiers: JSON.parse(String(r.tiers)) as string[],
      error: (r.error as string | null) ?? null,
    };
  }

  private steps(jobId: string): StepRow[] {
    const rows = this.db.prepare("select * from steps where job_id = ? order by idx").all(jobId) as Row[];
    return rows.map((r) => ({
      jobId: String(r.job_id),
      id: String(r.id),
      idx: Number(r.idx),
      stack: String(r.stack),
      kind: String(r.kind),
      label: String(r.label),
      status: r.status as StepStatus,
      startedAt: r.started_at === null ? null : Number(r.started_at),
      finishedAt: r.finished_at === null ? null : Number(r.finished_at),
      error: (r.error as string | null) ?? null,
      log: (r.log as string | null) ?? null,
    }));
  }

  private toJob(r: Row): JobRow {
    return {
      id: String(r.id),
      action: String(r.action),
      targets: JSON.parse(String(r.targets)) as string[],
      mode: String(r.mode),
      profile: String(r.profile),
      status: r.status as JobStatus,
      startedAt: Number(r.started_at),
      finishedAt: r.finished_at === null ? null : Number(r.finished_at),
      summary: (r.summary as string | null) ?? null,
    };
  }
}
