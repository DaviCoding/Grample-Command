"use client";

import { useCallback, useEffect, useState } from "react";
import type { ToolStatus } from "@/engine/tools/tools";
import { ApiError, api } from "../_lib/api";

const STATE = {
  running: { label: "no ar", tone: "ok" },
  stopped: { label: "parado", tone: "" },
  starting: { label: "subindo…", tone: "warn" },
  stopping: { label: "parando…", tone: "warn" },
  unavailable: { label: "indisponível", tone: "bad" },
} as const;

export function ToolsPanel() {
  const [tools, setTools] = useState<ToolStatus[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    try {
      setTools((await api<{ tools: ToolStatus[] }>("/api/tools")).tools);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) window.location.assign("/login");
      else setError((e as Error).message);
    }
  }, []);

  const working = tools.some((t) => t.state === "starting" || t.state === "stopping");
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), working ? 2000 : 8000);
    return () => clearInterval(timer);
  }, [load, working]);

  async function act(id: string, action: "start" | "stop") {
    setSending(true);
    try {
      await api("/api/tools", { body: { id, action } });
      setError(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  if (tools.length === 0 && !error) return null;
  return (
    <div className="grid">
      {error && <div className="notice bad">{error}</div>}
      {tools.map((t) => {
        const info = STATE[t.state];
        const busy = t.state === "starting" || t.state === "stopping";
        return (
          <div key={t.id} className="card">
            <div className="row">
              <h2>{t.label}</h2>
              <div className="spacer" />
              <span className={`badge ${info.tone} ${busy ? "pulse" : ""}`}>
                <i />
                {info.label}
              </span>
            </div>
            <div className="muted small" style={{ marginTop: 2 }}>
              stack {t.stack} · profile {t.profile}
              {t.container && <> · <span className="mono">{t.container}</span></>}
            </div>
            {t.detail && <div className="small muted" style={{ marginTop: 6 }}>{t.detail}</div>}
            {t.lastError && <div className="notice bad small" style={{ marginTop: 8, whiteSpace: "pre-wrap" }}>{t.lastError}</div>}
            <div className="row" style={{ marginTop: 12 }}>
              {t.state === "running" ? (
                <>
                  {t.url && (
                    <a className="btn btn-sm btn-primary" href={t.url} target="_blank" rel="noreferrer">
                      Abrir {t.url}
                    </a>
                  )}
                  <button className="btn btn-sm btn-danger" disabled={sending || busy} onClick={() => void act(t.id, "stop")}>
                    Parar
                  </button>
                </>
              ) : (
                <button className="btn btn-sm btn-primary" disabled={sending || busy || t.state === "unavailable"} onClick={() => void act(t.id, "start")}>
                  Subir {t.label}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
