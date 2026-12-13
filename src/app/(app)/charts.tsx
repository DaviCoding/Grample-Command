"use client";

import { useState } from "react";

export const PALETTE = ["#2563eb", "#16a34a", "#d97706", "#dc2626", "#9333ea", "#0891b2", "#db2777", "#65a30d", "#64748b", "#ea580c"];

export interface ChartSeries {
  name: string;
  color: string;
  points: { t: number; v: number | null }[];
}

const W = 640;
const H = 190;
const PAD = { l: 44, r: 10, t: 10, b: 22 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
}

export function LineChart({ series, from, to, format, title }: { series: ChartSeries[]; from: number; to: number; format: (v: number) => string; title: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const span = Math.max(1, to - from);
  const max = niceMax(Math.max(0, ...series.flatMap((s) => s.points.map((p) => p.v ?? 0))));
  const x = (t: number) => PAD.l + ((t - from) / span) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - v / max) * (H - PAD.t - PAD.b);
  const visible = series.map((s) => ({ ...s, points: s.points.filter((p) => p.t >= from) }));
  const times = [...new Set(visible.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b);

  const path = (s: ChartSeries) => {
    let d = "";
    let pen = false;
    for (const p of s.points) {
      if (p.v === null) {
        pen = false;
        continue;
      }
      d += `${pen ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
      pen = true;
    }
    return d;
  };

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    if (times.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const t = from + ((px - PAD.l) / (W - PAD.l - PAD.r)) * span;
    setHover(times.reduce((best, cur) => (Math.abs(cur - t) < Math.abs(best - t) ? cur : best), times[0]!));
  }

  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const minutes = Math.round(span / 60000);
  const tip = hover === null ? null : visible.map((s) => ({ name: s.name, color: s.color, v: s.points.find((p) => p.t === hover)?.v ?? null }));
  const tipLeft = hover === null ? 0 : (x(hover) / W) * 100;

  return (
    <div className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        {ticks.map((k) => (
          <g key={k}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(max * k)} y2={y(max * k)} className="grid-line" />
            <text x={PAD.l - 6} y={y(max * k) + 4} textAnchor="end" className="axis">
              {format(max * k)}
            </text>
          </g>
        ))}
        <text x={PAD.l} y={H - 5} className="axis">
          -{minutes} min
        </text>
        <text x={W - PAD.r} y={H - 5} textAnchor="end" className="axis">
          agora
        </text>
        {visible.map((s) => (
          <path key={s.name} d={path(s)} fill="none" stroke={s.color} strokeWidth={1.75} strokeLinejoin="round" />
        ))}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={H - PAD.b} className="hover-line" />}
      </svg>
      {tip && (
        <div className="chart-tip" style={{ left: `${Math.min(tipLeft, 70)}%` }}>
          <div className="muted small">{new Date(hover!).toLocaleTimeString()}</div>
          {tip.map((s) => (
            <div key={s.name} className="small">
              <i style={{ background: s.color }} /> {s.name}: <b>{s.v === null ? "—" : format(s.v)}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function Legend({ items }: { items: { name: string; color: string }[] }) {
  return (
    <div className="legend small">
      {items.map((i) => (
        <span key={i.name}>
          <i style={{ background: i.color }} />
          {i.name}
        </span>
      ))}
    </div>
  );
}
