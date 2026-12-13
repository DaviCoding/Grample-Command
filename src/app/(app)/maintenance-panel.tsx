"use client";

import { useState } from "react";
import type { MaintenanceScope, MaintenanceState } from "@/engine/maintenance/plan";
import { api } from "../_lib/api";

export interface MaintenanceStart {
  jobId: string;
  title: string;
  steps: { id: string; label: string }[];
  warnings: string[];
}

type Pending = { action: "on"; scope: MaintenanceScope } | { action: "off" };

const TEXT: Record<MaintenanceScope, { title: string; body: string }> = {
  frontend: {
    title: "Manutenção do frontend",
    body: "O frontend sai do ar e uma página de manutenção assume a mesma porta. Backend, gl, Postgres e Redis continuam rodando.",
  },
  full: {
    title: "Manutenção completa",
    body: "Faz backup antes. Derruba frontend, backend, gl, Postgres e Redis, e o frontend mostra a página \u201csem conexão\u201d. O OpenResty continua no ar e mostra a página padrão para as falhas de conexão.",
  },
};

export function MaintenancePanel({ active, disabled, onStarted }: { active: MaintenanceState | null; disabled: boolean; onStarted: (s: MaintenanceStart) => void }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm(ev: React.FormEvent) {
    ev.preventDefault();
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ jobId: string; action: "on" | "off"; scope: MaintenanceScope; warnings: string[]; steps: { id: string; label: string }[] }>(
        "/api/maintenance",
        { body: { ...pending, password } },
      );
      const title = res.action === "off" ? "Sair da manutenção" : TEXT[res.scope].title;
      onStarted({ jobId: res.jobId, title, steps: res.steps, warnings: res.warnings });
      setPending(null);
      setPassword("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <div className="row">
        <h2>Manutenção</h2>
        {active ? (
          <span className="badge warn">
            <i />
            em manutenção: {active.scope === "full" ? "completa" : "frontend"}
          </span>
        ) : (
          <span className="badge ok">
            <i />
            operando normalmente
          </span>
        )}
      </div>

      {active ? (
        <>
          <div className="notice warn">
            Ativa desde {new Date(active.since).toLocaleString()}. Enquanto estiver ativa, as stacks da manutenção não podem ser subidas nem derrubadas pelo painel.
          </div>
          {active.error && <div className="notice bad small">Última tentativa falhou: {active.error}. Tente sair de novo para restaurar.</div>}
          <div className="row">
            <button className="btn btn-primary" disabled={disabled || busy} onClick={() => setPending({ action: "off" })}>
              Sair da manutenção
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="muted small">Para interromper o site de forma controlada. Cada ação pede a senha do administrador.</div>
          <div className="row">
            <button className="btn" disabled={disabled || busy} onClick={() => setPending({ action: "on", scope: "frontend" })}>
              Manutenção do frontend
            </button>
            <button className="btn btn-danger" disabled={disabled || busy} onClick={() => setPending({ action: "on", scope: "full" })}>
              Manutenção completa
            </button>
          </div>
        </>
      )}

      {pending && (
        <div className="overlay" role="dialog" aria-modal="true">
          <form className="modal stack" onSubmit={confirm}>
            <h2>{pending.action === "off" ? "Sair da manutenção" : TEXT[pending.scope].title}</h2>
            <p className="muted small" style={{ margin: 0 }}>
              {pending.action === "off" ? "As stacks voltam ao modo em que estavam antes. O frontend só sai da página de manutenção depois que o resto estiver saudável." : TEXT[pending.scope].body}
            </p>
            {error && <div className="notice bad small">{error}</div>}
            <input className="input" type="password" autoFocus autoComplete="current-password" placeholder="Senha do administrador" value={password} onChange={(e) => setPassword(e.target.value)} />
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => { setPending(null); setPassword(""); setError(null); }}>
                Cancelar
              </button>
              <button className={`btn ${pending.action === "on" && pending.scope === "full" ? "btn-danger" : "btn-primary"}`} disabled={busy || password.length === 0}>
                {busy ? "Iniciando…" : "Confirmar"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
