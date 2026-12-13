"use client";

import { useCallback, useEffect, useState } from "react";
import type { HealthReport } from "@/engine/observe/health";
import { ApiError, api } from "../_lib/api";

const TONE = { ok: "ok", warn: "warn", bad: "bad", unknown: "" } as const;
const LABEL = { ok: "ok", warn: "atenção", bad: "problema", unknown: "—" } as const;
const OVERALL = { ok: "Tudo certo", warn: "Há pontos de atenção", bad: "Há problemas" } as const;

export function HealthPanel() {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showOk, setShowOk] = useState(false);

  const run = useCallback(async (fresh: boolean) => {
    setLoading(true);
    try {
      setReport(await api<HealthReport>(`/api/health${fresh ? "?fresh=1" : ""}`));
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) window.location.assign("/login");
      else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void run(false);
  }, [run]);

  const checks = report?.checks.filter((c) => showOk || c.status === "warn" || c.status === "bad") ?? [];
  return (
    <div className="card stack">
      <div className="row">
        <h2>Saúde</h2>
        {report && (
          <span className={`badge ${TONE[report.status]}`}>
            <i />
            {OVERALL[report.status]}
          </span>
        )}
        <div className="spacer" />
        <label className="check small">
          <input type="checkbox" checked={showOk} onChange={(e) => setShowOk(e.target.checked)} />
          mostrar itens ok
        </label>
        <button className="btn btn-sm btn-primary" disabled={loading} onClick={() => void run(true)}>
          {loading ? "Analisando…" : "Analisar agora"}
        </button>
      </div>
      {error && <div className="notice bad">{error}</div>}
      {report && (
        <>
          <div className="muted small">
            {report.counts.ok} ok · {report.counts.warn} atenção · {report.counts.bad} problema(s) · {report.counts.unknown} sem dados · {new Date(report.generatedAt).toLocaleTimeString()}
          </div>
          {checks.length === 0 && <div className="notice ok">Nenhum alerta. Marque “mostrar itens ok” para ver tudo que foi verificado.</div>}
          <div className="stack" style={{ gap: 8 }}>
            {checks.map((c) => (
              <div key={c.id} className={`notice ${c.status === "bad" ? "bad" : c.status === "warn" ? "warn" : c.status === "ok" ? "ok" : ""}`}>
                <div>
                  <b>{c.title}</b> <span className="small">· {LABEL[c.status]}</span>: {c.detail}
                  {c.hint && <div className="small" style={{ opacity: 0.85 }}>→ {c.hint}</div>}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
