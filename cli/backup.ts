import path from "node:path";
import { BackupScheduler } from "../src/engine/backup/scheduler";
import type { BackupSet } from "../src/engine/backup/service";
import type { Engine } from "../src/engine/engine";
import { c } from "./render";

export interface BackupFlags {
  noPrune?: boolean;
  dryRun?: boolean;
  out?: string;
  noDecrypt?: boolean;
  json?: boolean;
}

const MB = 1024 * 1024;
const size = (bytes: number) => (bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${(bytes / 1024).toFixed(1)} KB`);

function when(ms: number, tz: string): string {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: tz, dateStyle: "short", timeStyle: "short" }).format(new Date(ms));
}

function ago(ms: number, now = Date.now()): string {
  const h = Math.max(0, Math.round((now - ms) / 3_600_000));
  return h < 48 ? `há ${h} h` : `há ${Math.round(h / 24)} dias`;
}

const ENV_KEYS = ["BACKUP_R2_ACCOUNT_ID", "BACKUP_R2_ACCESS_KEY_ID", "BACKUP_R2_SECRET_ACCESS_KEY"];

function printSets(sets: BackupSet[], tz: string): void {
  if (sets.length === 0) {
    console.log(c.dim("Nenhum backup no bucket."));
    return;
  }
  for (const tier of ["daily", "weekly", "monthly"] as const) {
    const own = sets.filter((s) => s.tier === tier);
    console.log(c.bold(`${tier} (${own.length})`));
    for (const s of own) {
      const flag = s.complete ? "" : c.yellow("  incompleto");
      console.log(`  ${s.id}  ${when(s.createdAt, tz)}  ${size(s.bytes).padStart(9)}${flag}`);
    }
  }
  console.log(c.dim(`\nTotal: ${size(sets.reduce((a, s) => a + s.bytes, 0))} em ${sets.length} conjuntos`));
}

export async function backupCommand(engine: Engine, args: string[], flags: BackupFlags): Promise<number> {
  const [sub = "status", ...rest] = args;
  const cfg = engine.backupConfig;
  const service = engine.backup;

  if (sub === "status") {
    const missing = ENV_KEYS.filter((k) => !process.env[k]);
    console.log(c.bold("Backup"));
    if (!cfg) {
      console.log("  configuração ausente");
      return 2;
    }
    console.log(`  habilitado    ${cfg.enabled ? "sim" : "não"}`);
    console.log(`  credenciais   ${missing.length === 0 ? c.green("configuradas") : c.red(`faltam ${missing.join(", ")}`)}`);
    console.log(`  bucket        ${process.env.BACKUP_R2_BUCKET || "database-backups"}`);
    console.log(`  prefixo       ${cfg.prefix || "(raiz do bucket)"}`);
    console.log(`  agenda        diária às ${cfg.time} (${cfg.timezone})`);
    console.log(`  retenção      ${cfg.retention.daily} diários · ${cfg.retention.weekly} semanais · ${cfg.retention.monthly} mensais`);
    console.log(`  fontes        postgres (${cfg.postgresContainer})${cfg.redisContainer ? `, redis (${cfg.redisContainer})` : ""}`);
    console.log(`  criptografia  ${service?.encrypting ? "ligada" : "desligada"}`);
    const last = engine.store.lastSuccessfulBackup();
    console.log(`  último ok     ${last ? `${when(last.finishedAt, cfg.timezone)} (${ago(last.finishedAt)})` : c.yellow("nenhum")}`);
    const recent = engine.store.listBackups(5);
    if (recent.length) {
      console.log(c.bold("\nExecuções recentes"));
      for (const r of recent) {
        const mark = r.status === "ok" ? c.green("✔") : c.red("✖");
        console.log(`  ${mark} ${when(r.startedAt, cfg.timezone)}  ${r.reason.padEnd(9)} ${r.status === "ok" ? `${size(r.bytes)} → ${r.tiers.join("+")}` : c.red(r.error ?? "falhou")}`);
      }
    }
    return 0;
  }

  if (!service || !cfg) {
    console.error("Backup não configurado. Defina BACKUP_R2_ACCOUNT_ID, BACKUP_R2_ACCESS_KEY_ID e BACKUP_R2_SECRET_ACCESS_KEY (e habilite 'backup' em command.config.json).");
    return 2;
  }

  if (sub === "run") {
    const res = await service.run({ prune: !flags.noPrune, reason: "manual" });
    if (res.status === "busy") {
      console.log(c.red("Já existe um backup em andamento."));
      return 3;
    }
    if (res.status === "failed") {
      console.log(c.red(`✖ Backup falhou: ${res.error}`));
      return 1;
    }
    console.log(c.green(`✔ Backup ${res.id} enviado (${size(res.bytes)})`));
    console.log(`  camadas: daily${res.promoted.length ? ` + ${res.promoted.join(" + ")}` : ""}`);
    if (res.pruned.length) console.log(`  removidos pela retenção: ${res.pruned.length} (${res.pruned.join(", ")})`);
    return 0;
  }

  if (sub === "list") {
    const sets = await service.list();
    if (flags.json) console.log(JSON.stringify(sets.map(({ objects, ...s }) => ({ ...s, objects: objects.length })), null, 2));
    else printSets(sets, cfg.timezone);
    return 0;
  }

  if (sub === "prune") {
    const res = await service.prune({ dryRun: flags.dryRun });
    if (res.removed.length === 0) console.log(c.green("✔ Nada a remover."));
    for (const r of res.removed) console.log(`${flags.dryRun ? c.yellow("removeria") : c.red("removido")}  ${r.set.tier}/${r.set.id}  ${c.dim(r.reason)}`);
    console.log(c.dim(`\n${res.kept.length} conjuntos mantidos${flags.dryRun ? " (simulação, nada foi excluído)" : ""}`));
    return 0;
  }

  if (sub === "download") {
    const ref = rest[0] ?? "latest";
    const out = path.resolve(flags.out ?? path.join("backups", ref.replace("/", "-")));
    const res = await service.download(ref, out, { decrypt: !flags.noDecrypt });
    console.log(c.green(`✔ ${res.set} baixado em ${out}`));
    for (const f of res.files) console.log(`  ${path.basename(f)}`);
    return 0;
  }

  if (sub === "verify") {
    const res = await service.verify(rest[0]);
    console.log(c.bold(`Verificação de ${res.set}`));
    for (const ch of res.checks) console.log(`  ${ch.ok ? c.green("✔") : c.red("✖")} ${ch.name}: ${ch.detail}`);
    return res.ok ? 0 : 1;
  }

  if (sub === "daemon") {
    const scheduler = new BackupScheduler({
      time: cfg.time,
      timezone: cfg.timezone,
      retryMs: cfg.retryMinutes * 60_000,
      lastSuccessAt: () => engine.store.lastSuccessfulBackup()?.finishedAt ?? null,
      run: async () => {
        console.log(c.cyan(`▶ ${new Date().toISOString()} iniciando backup agendado`));
        const res = await service.run({ reason: "agendado" });
        console.log(res.status === "ok" ? c.green(`  ✔ ${res.id} (${size(res.bytes)})`) : c.red(`  ✖ ${res.status}: ${res.error ?? ""}`));
        return res;
      },
    });
    console.log(`Agendador ativo: diário às ${cfg.time} (${cfg.timezone}). Ctrl+C encerra.`);
    scheduler.start();
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    scheduler.stop();
    return 0;
  }

  console.error(`Subcomando desconhecido: backup ${sub}`);
  return 2;
}
