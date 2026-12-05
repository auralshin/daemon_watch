import { createHash } from "node:crypto";
import type { Bar, DataSpec } from "../types.ts";
import { rng } from "../rng.ts";
import { hlCandles, hlFunding, INTERVAL_MS, type FundingPoint, type HlDeps } from "./hyperliquid.ts";
import { syntheticBars } from "./synthetic.ts";

export type Dataset = { market: string; intervalMs: number; start: number; end: number; bars: Bar[]; funding: FundingPoint[]; hash: string };

export function datasetHash(bars: Bar[], funding: FundingPoint[]): string {
  return createHash("sha256").update(JSON.stringify({ bars, funding })).digest("hex");
}

export async function loadData(spec: DataSpec, seed: string, deps: HlDeps): Promise<Dataset> {
  if (spec.source === "synthetic") {
    const { start, bars, funding } = syntheticBars(spec, rng(seed).fork("data"));
    return { market: spec.market, intervalMs: spec.intervalMs, start, end: start + bars.length * spec.intervalMs, bars, funding, hash: datasetHash(bars, funding) };
  }
  const intervalMs = INTERVAL_MS[spec.interval];
  if (!intervalMs) throw new Error(`unsupported interval ${spec.interval}`);
  const bars = await hlCandles(spec.market, spec.interval, spec.start, spec.end, deps);
  if (bars.length < 2) throw new Error(`hyperliquid returned ${bars.length} closed candles for ${spec.market} ${spec.interval}; it keeps only the latest 5000`);
  const start = bars[0].t, end = bars[bars.length - 1].t + intervalMs;
  // Only the span the candles cover: a wide request would otherwise page funding into the rate limit.
  const funding = await hlFunding(spec.market, start, end, deps);
  return { market: spec.market, intervalMs, start, end, bars, funding, hash: datasetHash(bars, funding) };
}
