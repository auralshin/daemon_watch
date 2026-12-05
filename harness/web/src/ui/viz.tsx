import type { ReactNode } from "react";
import { fmtHf, fmtNum, utilTone } from "../lib/format.ts";
import type { Tone } from "./basics.tsx";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export type GaugeProps = {
  /** Health factor. null, Infinity, -1 or a huge value (no debt) render as ∞. */
  value: number | null | undefined;
  /** The mandate's minimum health factor: a tick with its value. */
  min?: number;
  label?: ReactNode;
  size?: number;
};
/** 180° health-factor arc on a log scale from 1 to 5 (pinned above 5). Zones follow the Aave app: <1.1, 1.1-3, ≥3. */
export function Gauge({ value, min, label = "Health factor", size = 168 }: GaugeProps) {
  const infinite = value === null || value === undefined || value === Infinity || value === -1 || value > 1e6;
  const frac = (hf: number) => clamp(Math.log(Math.max(hf, 1)) / Math.log(5), 0, 1);
  const f = infinite ? 1 : frac(value);
  const tone = infinite || value >= 3 ? "up" : value >= 1.1 ? "warn" : "down";
  const W = 168;
  const cx = 84;
  const cy = 86;
  const r = 66;
  const pt = (fr: number, rr = r) => [cx + rr * Math.cos(Math.PI * (1 - fr)), cy - rr * Math.sin(Math.PI * (1 - fr))] as const;
  const arc = (a: number, b: number) => {
    const [x0, y0] = pt(a);
    const [x1, y1] = pt(b);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };
  const z1 = frac(1.1);
  const z2 = frac(3);
  const [kx, ky] = pt(f);
  const minF = min ? frac(min) : null;
  return (
    <figure className="gauge" style={{ width: size }} role="meter" aria-valuemin={1} aria-valuemax={5} aria-valuenow={infinite ? 5 : value} aria-label={`health factor ${fmtHf(value)}`}>
      <svg viewBox={`0 0 ${W} 100`} width={size} height={(size * 100) / W}>
        <path d={arc(0, z1)} className="gz gz-down" />
        <path d={arc(z1, z2)} className="gz gz-warn" />
        <path d={arc(z2, 1)} className="gz gz-up" />
        {f > 0.001 && <path d={arc(0, f)} className={`gv ${tone}`} />}
        <circle cx={kx} cy={ky} r="6" className={`gknob ${tone}`} />
        {minF !== null && (
          <g className="gmin">
            <line x1={pt(minF, r - 9)[0]} y1={pt(minF, r - 9)[1]} x2={pt(minF, r + 9)[0]} y2={pt(minF, r + 9)[1]} />
            <text x={pt(minF, r + 17)[0]} y={pt(minF, r + 17)[1]} textAnchor="middle">
              {fmtNum(min, 2)}
            </text>
          </g>
        )}
      </svg>
      <figcaption>
        <span className={`gauge-value num ${tone}`}>{fmtHf(value)}</span>
        <span className="label">{label}</span>
      </figcaption>
    </figure>
  );
}

export type MeterProps = {
  value: number;
  max: number;
  label?: ReactNode;
  /** Formats value and max for the readout (default: 2 decimals). */
  format?: (v: number) => string;
  /** A ghost segment after `value`, e.g. the ticket being previewed. */
  ghost?: number;
  /** Extra ticks on the bar, as absolute values on the same scale (e.g. max LTV, liquidation threshold). */
  markers?: { at: number; label: string; tone?: Tone }[];
  /** Where this limit is checked (gate 4, GuardHook...): a muted line under the label. */
  enforcedAt?: string[];
  /** Fixed tone instead of guard/warn/down by utilisation. */
  tone?: Tone;
  compact?: boolean;
};
/** Utilisation bar: plain under 70%, amber 70-90%, red over 90%. */
export function Meter({ value, max, label, format = (v) => fmtNum(v, 2), ghost, markers, enforcedAt, tone, compact }: MeterProps) {
  const ratio = max > 0 ? value / max : 0;
  const t = tone ?? utilTone(value, max);
  const ghostRatio = ghost && max > 0 ? Math.min(ghost / max, 1 - Math.min(ratio, 1)) : 0;
  const over = ghost !== undefined && max > 0 && (value + ghost) / max > 1;
  // nbsp keeps "gate 4" on one line; breaks only fall between entries.
  const enf = enforcedAt?.length ? enforcedAt.map((e) => e.replace(/ /g, " ")).join(" · ") : null;
  return (
    <div className={`meter${compact ? " meter-compact" : ""}`}>
      {(label || !compact) && (
        <div className="meter-head">
          <span className="meter-label" title={enf ? `enforced at ${enf}` : undefined}>
            {label}
            {enf && <span className="meter-enf">{enf}</span>}
          </span>
          <span className="num meter-read">
            {format(value)} <span className="dim">/ {format(max)}</span> <span className={t === "warn" || t === "down" ? t : "dim"}>{fmtNum(ratio * 100, ratio < 0.1 ? 1 : 0)}%</span>
          </span>
        </div>
      )}
      <div className="meter-track" role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
        <div className={`meter-fill bg-${t}`} style={{ transform: `scaleX(${clamp(ratio, 0, 1)})` }} />
        {ghostRatio > 0 && <div className={`meter-ghost${over ? " over" : ""}`} style={{ left: `${clamp(ratio, 0, 1) * 100}%`, width: `${ghostRatio * 100}%` }} />}
        {markers?.map((m) => (
          <span key={m.label} className={`meter-mark tone-${m.tone ?? "neutral"}`} style={{ left: `${clamp(max > 0 ? m.at / max : 0, 0, 1) * 100}%` }} title={m.label}>
            <span className="meter-mark-label">{m.label}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

export type SparklineProps = {
  data: readonly number[];
  width?: number;
  height?: number;
  /** "auto": up when the last point is at or above the first. */
  tone?: Tone | "auto";
  fill?: boolean;
  /** Dotted horizontal reference (e.g. starting value). */
  baseline?: number;
  strokeWidth?: number;
};
export function Sparkline({ data, width = 120, height = 32, tone = "auto", fill = true, baseline, strokeWidth = 1.5 }: SparklineProps) {
  const pts = data.filter(Number.isFinite);
  if (pts.length < 2) return <svg width={width} height={height} className="spark" aria-hidden="true" />;
  const t = tone === "auto" ? (pts[pts.length - 1] >= pts[0] ? "up" : "down") : tone;
  const lo = Math.min(...pts, baseline ?? Infinity);
  const hi = Math.max(...pts, baseline ?? -Infinity);
  const span = hi - lo || 1;
  const x = (i: number) => (i / (pts.length - 1)) * (width - 2) + 1;
  const y = (v: number) => height - 2 - ((v - lo) / span) * (height - 4);
  const line = pts.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={`spark tone-${t}`} aria-hidden="true">
      {baseline !== undefined && <line x1="0" x2={width} y1={y(baseline)} y2={y(baseline)} className="spark-base" />}
      {fill && <path d={`${line}L${x(pts.length - 1).toFixed(1)} ${height}L${x(0).toFixed(1)} ${height}Z`} fill="currentColor" fillOpacity={0.1} />}
      <path d={line} fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
