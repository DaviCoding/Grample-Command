"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MetricsSample } from "@/engine/observe/metrics";
import { formatBytes } from "@/engine/observe/units";
import { ApiError, api } from "../_lib/api";
import { Legend, LineChart, PALETTE, type ChartSeries } from "./charts";

const WINDOWS = [
  { label: "5 min", ms: 5 * 60_000 },
  { label: "15 min", ms: 15 * 60_000 },
  { label: "30 min", ms: 30 * 60_000 },
];
const short = (name: string) => name.replace(/^grample-/, "");

export function MetricsPanel() {
  const [samples, setSamples] = useState<MetricsSample[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [windowMs, setWindowMs] = useState(WINDOWS[0]!.ms);
  const last = useRef(0);

  const load = useCallback(async () => {
    if (document.hidden) return;
    try {
      const res = await api<{ samples: MetricsSample[]; error: string | null }>(`/api/metrics?since=${last.current}&limit=360`);
      setError(res.error);
      if (res.samples.length > 0) {
        last.current = res.samples[res.samples.length - 1]!.ts;
        setSamples((prev) => [...prev, ...res.samples].slice(-360));
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) window.location.assign("/login");
      else setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);

  const to = samples[samples.length - 1]?.ts ?? Date.now();
  const from = to - windowMs;
  const names = useMemo(() => [...new Set(samples.flatMap((s) => Object.keys(s.containers)))].sort(), [samples]);
  const color = (name: string) => PALETTE[names.indexOf(name) % PALETTE.length]!;
  const build = (pick: (c: MetricsSample["containers"][string]) => number | null): ChartSeries[] =>
    names.map((n) => ({ name: short(n), color: color(n), points: samples.map((s) => ({ t: s.ts, v: s.containers[n] ? pick(s.containers[n]!) : null })) }));

  const latest = samples[samples.length - 1];
  const legend = names.map((n) => ({ name: short(n), color: color(n) }));

  return (
    <div className="card stack">
      <div className="row">
        <h2>Métricas</h2>
        <div className="spacer" />
        <div className="segmented" role="group" aria-label="Janela">
          {WINDOWS.map((w) => (
            <button key={w.ms} aria-pressed={windowMs === w.ms} onClick={() => setWindowMs(w.ms)}>
              {w.label}
            </button>
          ))}
        </div>
      </div>
      {error && <div className="notice warn">Não foi possível ler as métricas: {error}</div>}
      {!latest && !error && <p className="muted">Coletando a primeira amostra…</p>}
      {latest && names.length === 0 && <p className="muted">Nenhum container das stacks está em execução.</p>}
      {names.length > 0 && (
        <>
          <div className="charts">
            <div>
              <div className="small muted">CPU (100% = um núcleo)</div>
              <LineChart title="CPU por container" series={build((c) => c.cpu)} from={from} to={to} format={(v) => `${v >= 10 ? v.toFixed(0) : v.toFixed(1)}%`} />
            </div>
            <div>
              <div className="small muted">Memória</div>
              <LineChart title="Memória por container" series={build((c) => c.memBytes)} from={from} to={to} format={formatBytes} />
            </div>
          </div>
          <Legend items={legend} />
          <div className="table-wrap">
            <table className="table small">
              <thead>
                <tr>
                  <th>Container</th>
                  <th>CPU</th>
                  <th>Memória</th>
                  <th>Rede ↓ / ↑</th>
                  <th>Disco lido / escrito</th>
                  <th>PIDs</th>
                </tr>
              </thead>
              <tbody>
                {names.map((n) => {
                  const c = latest?.containers[n];
                  return (
                    <tr key={n}>
                      <td className="mono">{n}</td>
                      <td>{c?.cpu === null || !c ? "—" : `${c.cpu.toFixed(1)}%`}</td>
                      <td>{c ? `${formatBytes(c.memBytes)}${c.memPercent !== null ? ` (${c.memPercent.toFixed(1)}%)` : ""}` : "parado"}</td>
                      <td>{c ? `${formatBytes(c.netRx)} / ${formatBytes(c.netTx)}` : "—"}</td>
                      <td>{c ? `${formatBytes(c.blockRead)} / ${formatBytes(c.blockWrite)}` : "—"}</td>
                      <td>{c?.pids ?? "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="muted small">Disco livre no host: {formatBytes(latest?.diskFreeBytes ?? null)}. O histórico fica na memória do servidor e some ao reiniciá-lo.</div>
        </>
      )}
    </div>
  );
}
