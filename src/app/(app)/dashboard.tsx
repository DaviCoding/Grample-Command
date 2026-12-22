"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Plan } from "@/engine/plan/planner";
import type { BackupRow, JobRow } from "@/engine/store/store";
import type { ActionKind, Finding, Mode, StackState } from "@/engine/types";
import { ApiError, api } from "../_lib/api";
import { useEngineEvents, type EngineMessage } from "../_lib/useEngineEvents";
import type { MaintenanceState } from "@/engine/maintenance/plan";
import { HealthPanel } from "./health-panel";
import { MaintenancePanel } from "./maintenance-panel";
import { MetricsPanel } from "./metrics-panel";
import { RedisPanel } from "./redis-panel";
import { ToolsPanel } from "./tools-panel";

interface StackInfo {
  id: string;
  project: string;
  watch: boolean;
  stateful: boolean;
  devOnly: boolean;
  dependsOn: { stack: string; type: "hard" | "soft" }[];
  state: StackState | null;
}

interface StatusResponse {
  profile: { id: string; role: "dev" | "server"; allowedModes: Mode[] };
  network: string;
  stacks: StackInfo[];
  watches: string[];
  recentJobs: JobRow[];
  maintenance: MaintenanceState | null;
}

interface PlanResponse {
  plan: Plan;
  findings: Finding[];
  blocked: boolean;
}

interface BackupStatus {
  enabled: boolean;
  credentials: boolean;
  encryption: boolean;
  bucket: string;
  schedule: { time: string; timezone: string } | null;
  retention: { daily: number; weekly: number; monthly: number } | null;
  scheduler: boolean;
  running: boolean;
  lastSuccess: BackupRow | null;
}

interface ActionRequest {
  kind: ActionKind;
  stacks: string[] | "all";
  mode: Mode;
  withDeps?: boolean;
  withDependents?: boolean;
}

type StepStatus = "pending" | "running" | "ok" | "failed" | "skipped";
type JobStatus = "pending" | "running" | "ok" | "failed" | "blocked" | "locked";

interface ActiveJob {
  id: string;
  title: string;
  status: JobStatus;
  steps: { id: string; label: string; status: StepStatus; error?: string }[];
  lines: string[];
  findings: Finding[];
}

const STATUS: Record<string, { label: string; tone: "ok" | "warn" | "bad" | "" }> = {
  up: { label: "no ar", tone: "ok" },
  starting: { label: "iniciando", tone: "warn" },
  partial: { label: "parcial", tone: "warn" },
  unhealthy: { label: "com falha", tone: "bad" },
  down: { label: "parado", tone: "" },
};

const JOB_STATUS: Record<JobStatus, { label: string; tone: "ok" | "warn" | "bad" | "" }> = {
  pending: { label: "na fila", tone: "warn" },
  running: { label: "executando", tone: "warn" },
  ok: { label: "concluído", tone: "ok" },
  failed: { label: "falhou", tone: "bad" },
  blocked: { label: "bloqueado", tone: "bad" },
  locked: { label: "em uso", tone: "bad" },
};

function Badge({ tone, pulse, children }: { tone?: string; pulse?: boolean; children: React.ReactNode }) {
  return (
    <span className={`badge ${tone ?? ""} ${pulse ? "pulse" : ""}`}>
      <i />
      {children}
    </span>
  );
}

function Findings({ findings }: { findings: Finding[] }) {
  if (findings.length === 0) return <div className="notice ok">Nenhuma restrição encontrada</div>;
  return (
    <div className="stack" style={{ gap: 8 }}>
      {findings.map((f, i) => (
        <div key={i} className={`notice ${f.severity === "block" ? "bad" : "warn"}`}>
          <div>
            <b>{f.severity === "block" ? "Bloqueio" : "Aviso"}</b>
            {f.stack ? ` · ${f.stack}` : ""}: {f.message}
            {f.hint && <div className="small" style={{ opacity: 0.85 }}>→ {f.hint}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

function StackCard({ stack, mode, disabled, onAction }: { stack: StackInfo; mode: Mode; disabled: boolean; onAction: (kind: ActionKind, stack: StackInfo) => void }) {
  const state = stack.state;
  const info = STATUS[state?.status ?? "down"]!;
  const other: Mode = mode === "dev" ? "prod" : "dev";
  const unavailable = stack.devOnly && mode === "prod";
  return (
    <div className="card">
      <div className="row">
        <h2>{stack.id}</h2>
        {stack.stateful && <span className="badge">dados</span>}
        {stack.watch && <span className="badge">watch</span>}
        {stack.devOnly && <span className="badge">só dev</span>}
        <div className="spacer" />
        {state?.mode && <span className="badge">{state.mode}</span>}
        <Badge tone={info.tone} pulse={state?.status === "starting"}>
          {info.label}
        </Badge>
      </div>
      <div className="muted small" style={{ marginTop: 2 }}>
        {stack.project}
        {stack.dependsOn.length > 0 && <> · depende de {stack.dependsOn.map((d) => `${d.stack}${d.type === "soft" ? "~" : ""}`).join(", ")}</>}
      </div>
      <div className="containers small">
        {Object.values(state?.containers ?? {}).map((c) => (
          <div key={c.name}>
            <span className="mono">{c.name}</span>
            <span className="muted">{c.exists ? `${c.status}${c.health ? ` · ${c.health}` : ""}` : "ausente"}</span>
          </div>
        ))}
      </div>
      <div className="row">
        <button className="btn btn-sm btn-primary" disabled={disabled || unavailable} title={unavailable ? "Esta stack só existe em modo dev" : undefined} onClick={() => onAction("up", stack)}>
          Subir
        </button>
        {mode === "prod" && !stack.devOnly && (
          <button className="btn btn-sm" disabled={disabled} onClick={() => onAction("deploy", stack)}>
            Deploy
          </button>
        )}
        <button className="btn btn-sm" disabled={disabled || unavailable || !state || state.status === "down"} onClick={() => onAction("restart", stack)}>
          Reiniciar
        </button>
        {!stack.devOnly && (
          <button className="btn btn-sm" disabled={disabled || !state || state.status === "down"} onClick={() => onAction("switch-mode", stack)} title={`Trocar para ${other}`}>
            Trocar para {other}
          </button>
        )}
        <button className="btn btn-sm btn-danger" disabled={disabled || !state || state.status === "down"} onClick={() => onAction("down", stack)}>
          Derrubar
        </button>
      </div>
    </div>
  );
}

function PlanModal({ title, result, onCancel, onRun }: { title: string; result: PlanResponse; onCancel: () => void; onRun: () => void }) {
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <div className="modal stack">
        <h2>{title}</h2>
        <Findings findings={result.findings} />
        {result.plan.steps.length > 0 ? (
          <div className="steps">
            {result.plan.steps.map((s, i) => (
              <div key={s.id} className="step">
                <span className="muted small" style={{ width: 18 }}>
                  {i + 1}.
                </span>
                <span>{s.label}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted">Nada a executar.</p>
        )}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onCancel}>
            Cancelar
          </button>
          <button className="btn btn-primary" disabled={result.blocked || result.plan.steps.length === 0} onClick={onRun}>
            Executar
          </button>
        </div>
      </div>
    </div>
  );
}

function JobPanel({ job, onClose }: { job: ActiveJob; onClose: () => void }) {
  const log = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [job.lines.length]);
  const info = JOB_STATUS[job.status];
  const active = job.status === "pending" || job.status === "running";
  return (
    <div className="card stack">
      <div className="row">
        <h2>{job.title}</h2>
        <Badge tone={info.tone} pulse={active}>
          {info.label}
        </Badge>
        <div className="spacer" />
        {!active && (
          <button className="btn btn-sm" onClick={onClose}>
            Fechar
          </button>
        )}
      </div>
      {job.status === "blocked" && <Findings findings={job.findings} />}
      <div className="steps">
        {job.steps.map((s) => (
          <div key={s.id} className={`step ${s.status}`}>
            <span className="dot" />
            <span>
              {s.label}
              {s.error && <span className="small" style={{ color: "var(--bad)", display: "block", whiteSpace: "pre-wrap" }}>{s.error}</span>}
            </span>
          </div>
        ))}
      </div>
      {job.lines.length > 0 && (
        <pre className="log" ref={log}>
          {job.lines.join("\n")}
        </pre>
      )}
    </div>
  );
}

function ago(ms: number): string {
  const h = Math.max(0, Math.round((Date.now() - ms) / 3_600_000));
  return h < 48 ? `há ${h} h` : `há ${Math.round(h / 24)} dias`;
}

function BackupPanel({ backup, onRun, onPrune, busy }: { backup: BackupStatus; onRun: () => void; onPrune: () => void; busy: boolean }) {
  return (
    <div className="card stack">
      <div className="row">
        <h2>Backup</h2>
        {backup.running ? <Badge tone="warn" pulse>em andamento</Badge> : backup.credentials ? <Badge tone="ok">configurado</Badge> : <Badge tone="warn">sem credenciais</Badge>}
        <div className="spacer" />
        <button className="btn btn-sm btn-primary" disabled={busy || backup.running || !backup.credentials} onClick={onRun}>
          Executar agora
        </button>
        <button className="btn btn-sm" disabled={busy || !backup.credentials} onClick={onPrune}>
          Simular poda
        </button>
      </div>
      <dl className="kv">
        <dt>Bucket</dt>
        <dd className="mono">{backup.bucket}</dd>
        <dt>Agenda</dt>
        <dd>{backup.schedule ? `diária às ${backup.schedule.time} (${backup.schedule.timezone})${backup.scheduler ? "" : " · agendador desligado"}` : "—"}</dd>
        <dt>Retenção</dt>
        <dd>{backup.retention ? `${backup.retention.daily} diários · ${backup.retention.weekly} semanais · ${backup.retention.monthly} mensais` : "—"}</dd>
        <dt>Criptografia</dt>
        <dd>{backup.encryption ? "ligada" : "desligada"}</dd>
        <dt>Último sucesso</dt>
        <dd>{backup.lastSuccess ? `${new Date(backup.lastSuccess.finishedAt).toLocaleString()} (${ago(backup.lastSuccess.finishedAt)})` : "nenhum"}</dd>
      </dl>
    </div>
  );
}

export function Dashboard() {
  const router = useRouter();
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [backup, setBackup] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("dev");
  const [withDeps, setWithDeps] = useState(true);
  const [cascade, setCascade] = useState(false);
  const [pending, setPending] = useState<{ request: ActionRequest; title: string; result: PlanResponse } | null>(null);
  const [job, setJob] = useState<ActiveJob | null>(null);
  const [busy, setBusy] = useState(false);
  const modeReady = useRef(false);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api<StatusResponse>("/api/status"));
      setBackup(await api<BackupStatus>("/api/backup/status"));
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        router.replace("/login");
        return;
      }
      setError((e as Error).message);
    }
  }, [router]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (status && !modeReady.current) {
      modeReady.current = true;
      setMode(status.profile.allowedModes[0] ?? "prod");
    }
  }, [status]);

  useEngineEvents(
    useCallback(
      (e: EngineMessage) => {
        setJob((prev) => {
          if (!prev || prev.id !== e.jobId) return prev;
          switch (e.type) {
            case "job.started":
              return { ...prev, status: "running" };
            case "step.started":
              return { ...prev, status: "running", steps: prev.steps.some((s) => s.id === e.step.id) ? prev.steps.map((s) => (s.id === e.step.id ? { ...s, status: "running" } : s)) : [...prev.steps, { id: e.step.id, label: e.step.label, status: "running" }] };
            case "step.log":
              return { ...prev, lines: [...prev.lines, e.line].slice(-400) };
            case "step.finished":
              return { ...prev, steps: prev.steps.map((s) => (s.id === e.stepId ? { ...s, status: e.status, error: e.error } : s)) };
            case "job.finished":
              return { ...prev, status: e.status, findings: e.findings ?? prev.findings };
          }
        });
        if (e.type === "job.finished") void refresh();
      },
      [refresh],
    ),
  );

  const active = job !== null && (job.status === "pending" || job.status === "running");

  async function preview(request: ActionRequest, title: string) {
    setBusy(true);
    setError(null);
    try {
      setPending({ request, title, result: await api<PlanResponse>("/api/plan", { body: request }) });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function execute() {
    if (!pending) return;
    const { request, title, result } = pending;
    setPending(null);
    try {
      const { jobId } = await api<{ jobId: string }>("/api/jobs", { body: request });
      setJob({ id: jobId, title, status: "pending", steps: result.plan.steps.map((s) => ({ id: s.id, label: s.label, status: "pending" })), lines: [], findings: result.findings });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function onStackAction(kind: ActionKind, stack: StackInfo) {
    const other: Mode = mode === "dev" ? "prod" : "dev";
    const titles: Record<string, string> = { up: "Subir", deploy: "Deploy de", restart: "Reiniciar", down: "Derrubar", "switch-mode": `Trocar para ${other}:` };
    const request: ActionRequest =
      kind === "switch-mode"
        ? { kind, stacks: [stack.id], mode: other, withDeps }
        : kind === "down"
          ? { kind, stacks: [stack.id], mode: stack.state?.mode ?? mode, withDependents: cascade }
          : { kind, stacks: [stack.id], mode, withDeps: kind === "restart" ? false : withDeps };
    void preview(request, `${titles[kind]} ${stack.id}`);
  }

  async function logout() {
    await api("/api/auth/logout", { method: "POST", body: {} });
    router.replace("/login");
    router.refresh();
  }

  async function runBackup() {
    setBusy(true);
    try {
      await api("/api/backup/run", { method: "POST", body: {} });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function pruneBackup() {
    setBusy(true);
    try {
      const res = await api<{ kept: number; removed: { tier: string; id: string; reason: string }[] }>("/api/backup/prune", { body: { dryRun: true } });
      setError(null);
      setJob({
        id: "prune-preview",
        title: "Simulação de poda do backup",
        status: "ok",
        steps: [{ id: "summary", label: `${res.kept} conjuntos mantidos, ${res.removed.length} seriam removidos`, status: "ok" }],
        lines: res.removed.map((r) => `${r.tier}/${r.id}  ${r.reason}`),
        findings: [],
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const allowed = status?.profile.allowedModes ?? ["dev", "prod"];

  return (
    <div className="container">
      <header className="header">
        <div className="brand">
          <div className="logo">G</div>
          <div>
            <h1>Grample Command</h1>
            <div className="muted small">
              {status ? `${status.profile.id} · rede ${status.network}` : "carregando…"}
            </div>
          </div>
        </div>
        <div className="row">
          <div className="segmented" role="group" aria-label="Modo">
            {(["dev", "prod"] as Mode[]).map((m) => (
              <button key={m} aria-pressed={mode === m} disabled={!allowed.includes(m)} onClick={() => setMode(m)}>
                {m}
              </button>
            ))}
          </div>
          <label className="check">
            <input type="checkbox" checked={withDeps} onChange={(e) => setWithDeps(e.target.checked)} />
            incluir dependências
          </label>
          <label className="check">
            <input type="checkbox" checked={cascade} onChange={(e) => setCascade(e.target.checked)} />
            derrubar em cascata
          </label>
          <button className="btn" onClick={logout}>
            Sair
          </button>
        </div>
      </header>

      {error && <div className="notice bad" style={{ marginBottom: 12 }}>{error}</div>}
      {status && status.profile.role === "server" && mode === "dev" && <div className="notice warn" style={{ marginBottom: 12 }}>Este ambiente é um servidor: o modo dev será bloqueado.</div>}

      {job && (
        <div style={{ marginBottom: 16 }}>
          <JobPanel job={job} onClose={() => setJob(null)} />
        </div>
      )}

      <div className="section-title" style={{ marginTop: 0 }}>
        <h2>Stacks</h2>
        <div className="row">
          <button className="btn btn-sm btn-primary" disabled={busy || active || !!status?.maintenance} onClick={() => void preview({ kind: "up", stacks: "all", mode }, "Subir tudo")}>
            Subir tudo
          </button>
          <button className="btn btn-sm btn-danger" disabled={busy || active} onClick={() => void preview({ kind: "down", stacks: "all", mode, withDependents: true }, "Derrubar tudo")}>
            Derrubar tudo
          </button>
        </div>
      </div>
      <div className="grid">
        {status?.stacks.map((s) => (
          <StackCard key={s.id} stack={s} mode={mode} disabled={busy || active} onAction={onStackAction} />
        ))}
      </div>

      {status && status.watches.length > 0 && (
        <p className="muted small" style={{ marginTop: 12 }}>
          Watches ativos: {status.watches.map((w) => w.replace(":watch", "")).join(", ")}
        </p>
      )}

      <div className="section-title">
        <h2>Saúde e métricas</h2>
      </div>
      <div className="stack">
        <HealthPanel />
        <MetricsPanel />
      </div>

      <div className="section-title">
        <h2>Ferramentas</h2>
      </div>
      <div className="stack">
        <ToolsPanel />
        <RedisPanel />
      </div>

      {backup && (
        <>
          <div className="section-title">
            <h2>Operações</h2>
          </div>
          <MaintenancePanel
            active={status?.maintenance ?? null}
            disabled={busy || active}
            onStarted={(s) =>
              setJob({
                id: s.jobId,
                title: s.title,
                status: "pending",
                steps: s.steps.map((st) => ({ id: st.id, label: st.label, status: "pending" as const })),
                lines: s.warnings.map((w) => `Aviso: ${w}`),
                findings: [],
              })
            }
          />
          <BackupPanel backup={backup} onRun={() => void runBackup()} onPrune={() => void pruneBackup()} busy={busy} />
        </>
      )}

      {pending && <PlanModal title={pending.title} result={pending.result} onCancel={() => setPending(null)} onRun={() => void execute()} />}
    </div>
  );
}
