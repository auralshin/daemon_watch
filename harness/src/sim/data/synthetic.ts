// Synthetic price paths: GBM and Merton jump diffusion on log price, plus OU funding.
import type { Bar, DataSpec } from "../types.ts";
import type { Rng } from "../rng.ts";
import type { FundingPoint } from "./hyperliquid.ts";

export const YEAR_MS = 365 * 86_400_000;
/** Synthetic paths end here, before the mandate expires, so a long path never crosses expiry. */
export const SYNTHETIC_END = Date.UTC(2026, 10, 1);
const SUBSTEPS = 4;
const MAX_BARS = 50_000;
const DAILY_VOLUME_USD = 5e8;

type Synth = Extract<DataSpec, { source: "synthetic" }>;

export function syntheticBars(spec: Synth, r: Rng): { start: number; bars: Bar[]; funding: FundingPoint[] } {
  if (!Number.isSafeInteger(spec.bars) || spec.bars < 2 || spec.bars > MAX_BARS) throw new Error(`bars must be an integer in [2, ${MAX_BARS}]`);
  if (!Number.isSafeInteger(spec.intervalMs) || spec.intervalMs < 60_000) throw new Error("intervalMs must be at least 60000");
  if (!(spec.startPx > 0) || !(spec.vol >= 0) || !Number.isFinite(spec.drift)) throw new Error("startPx > 0, vol >= 0 and a finite drift are required");
  const merton = spec.model === "merton";
  const lambda = merton ? (spec.jumpIntensity ?? 6) : 0;
  const muJ = spec.jumpMean ?? -0.08;
  const sigJ = spec.jumpVol ?? 0.06;
  const kappa = Math.exp(muJ + (sigJ * sigJ) / 2) - 1;
  const dt = spec.intervalMs / YEAR_MS / SUBSTEPS;
  const drift = (spec.drift - (spec.vol * spec.vol) / 2 - lambda * kappa) * dt;
  const sd = spec.vol * Math.sqrt(dt);
  const path = r.fork("path");
  const volume = r.fork("volume");
  const start = SYNTHETIC_END - spec.bars * spec.intervalMs;
  const barsPerDay = 86_400_000 / spec.intervalMs;

  const bars: Bar[] = [];
  let x = Math.log(spec.startPx);
  for (let i = 0; i < spec.bars; i++) {
    const o = Math.exp(x);
    let h = o, l = o;
    for (let s = 0; s < SUBSTEPS; s++) {
      x += drift + sd * path.normal();
      if (lambda > 0) for (let j = path.poisson(lambda * dt); j > 0; j--) x += muJ + sigJ * path.normal();
      const p = Math.exp(x);
      if (p > h) h = p;
      if (p < l) l = p;
    }
    const c = Math.exp(x);
    bars.push({ t: start + i * spec.intervalMs, o, h, l, c, v: (DAILY_VOLUME_USD / barsPerDay / c) * (0.5 + volume.next()) });
  }

  // Funding: hourly OU around 0.01%/8h with a 24h half-life.
  const f = r.fork("funding");
  const mean = 1.25e-5, phi = Math.exp(-Math.LN2 / 24), sdF = 5e-6;
  const funding: FundingPoint[] = [];
  let rate = mean;
  const end = start + spec.bars * spec.intervalMs;
  for (let t = Math.ceil(start / 3_600_000) * 3_600_000; t < end; t += 3_600_000) {
    rate = mean + phi * (rate - mean) + sdF * f.normal();
    funding.push({ t, rateHourly: rate });
  }
  return { start, bars, funding };
}
