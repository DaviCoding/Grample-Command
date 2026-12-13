import { describe, expect, it } from "vitest";
import { backupConfigSchema } from "../src/engine/backup/config";
import { MemoryStore } from "../src/engine/backup/objects";
import { JobStore } from "../src/engine/store/store";
import type { ActionRequest, Finding } from "../src/engine/types";
import { makeEngine } from "./helpers";

const HOUR = 3_600_000;
const deploy: ActionRequest = { kind: "deploy", stacks: ["backend"], mode: "prod", withDeps: true };
const of = (f: Finding[]) => f.filter((x) => x.guard === "backup-recent");

function setup(options: { role?: "server" | "dev"; enabled?: boolean; configured?: boolean; requireRecentHours?: number; lastBackupHoursAgo?: number | null; failedOnly?: boolean }) {
  const made = makeEngine({
    role: options.role ?? "server",
    backup: {
      config: backupConfigSchema.parse({ enabled: options.enabled ?? true, requireRecentHours: options.requireRecentHours ?? 26 }),
      objects: options.configured === false ? null : new MemoryStore(),
    },
  });
  made.docker.up("grample-postgres", "grample-pgbouncer", "grample-redis");
  const hoursAgo = options.lastBackupHoursAgo;
  if (hoursAgo !== undefined && hoursAgo !== null) {
    const finishedAt = made.clock() - hoursAgo * HOUR;
    made.engine.store.recordBackup({ id: "x", startedAt: finishedAt - 1000, finishedAt, status: options.failedOnly ? "failed" : "ok", reason: "t", bytes: 1, tiers: ["daily"], error: null });
  }
  return made;
}

describe("guard backup-recent", () => {
  it("bloqueia deploy em produção no servidor sem nenhum backup", async () => {
    const res = await setup({ lastBackupHoursAgo: null }).engine.check(deploy);
    expect(of(res.findings)[0]).toMatchObject({ severity: "block", message: "Nenhum backup registrado" });
    expect(res.blocked).toBe(true);
  });

  it("bloqueia quando o último backup é mais velho que o limite", async () => {
    const f = of((await setup({ lastBackupHoursAgo: 30 }).engine.check(deploy)).findings);
    expect(f[0]).toMatchObject({ severity: "block" });
    expect(f[0]!.message).toContain("30 h");
  });

  it("libera com backup recente", async () => {
    expect(of((await setup({ lastBackupHoursAgo: 5 }).engine.check(deploy)).findings)).toEqual([]);
  });

  it("falhas não contam como backup", async () => {
    expect(of((await setup({ lastBackupHoursAgo: 1, failedOnly: true }).engine.check(deploy)).findings)[0]).toMatchObject({ severity: "block" });
  });

  it("requireRecentHours 0 desliga a exigência", async () => {
    expect(of((await setup({ requireRecentHours: 0, lastBackupHoursAgo: null }).engine.check(deploy)).findings)).toEqual([]);
  });

  it("só avisa quando o backup está habilitado mas sem credenciais", async () => {
    const f = of((await setup({ configured: false }).engine.check(deploy)).findings);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "warn" });
  });

  it("não interfere quando desabilitado, em dev ou sem stack com migração", async () => {
    expect(of((await setup({ enabled: false, lastBackupHoursAgo: null }).engine.check(deploy)).findings)).toEqual([]);
    const dev = setup({ role: "dev", lastBackupHoursAgo: null });
    expect(of((await dev.engine.check({ ...deploy, mode: "dev" })).findings)).toEqual([]);
    const infraOnly = setup({ lastBackupHoursAgo: null });
    expect(of((await infraOnly.engine.check({ kind: "deploy", stacks: ["infra"], mode: "prod" })).findings)).toEqual([]);
  });

  it("o prefixo padrão separa os ambientes e pode ser definido explicitamente", () => {
    const prefixOf = (role: "server" | "dev", prefix?: string) =>
      makeEngine({ role, backup: { config: backupConfigSchema.parse(prefix === undefined ? {} : { prefix }), objects: new MemoryStore() } }).engine.backup!.prefix;
    expect(prefixOf("server")).toBe("prod");
    expect(prefixOf("dev")).toBe("dev");
    expect(prefixOf("dev", "meu-prefixo")).toBe("meu-prefixo");
    expect(prefixOf("server", "")).toBe("");
    expect(prefixOf("dev", "/a/b/")).toBe("a/b");
  });

  it("o motor só expõe o serviço de backup quando há credenciais e está habilitado", () => {
    expect(setup({}).engine.backup).not.toBeNull();
    expect(setup({ configured: false }).engine.backup).toBeNull();
    expect(setup({ enabled: false }).engine.backup).toBeNull();
  });
});

describe("histórico de backups no store", () => {
  it("lista do mais recente e só considera sucessos em lastSuccessfulBackup", () => {
    const s = new JobStore();
    const row = (id: string, t: number, status: "ok" | "failed") => ({ id, startedAt: t, finishedAt: t + 10, status, reason: "r", bytes: 5, tiers: ["daily"], error: status === "failed" ? "boom" : null });
    s.recordBackup(row("a", 100, "ok"));
    s.recordBackup(row("b", 200, "failed"));
    s.recordBackup(row("c", 300, "ok"));
    expect(s.listBackups().map((b) => b.id)).toEqual(["c", "b", "a"]);
    expect(s.lastSuccessfulBackup()).toMatchObject({ id: "c", finishedAt: 310, tiers: ["daily"] });
    expect(s.listBackups(5)[1]).toMatchObject({ status: "failed", error: "boom" });
    expect(new JobStore().lastSuccessfulBackup()).toBeNull();
  });
});
