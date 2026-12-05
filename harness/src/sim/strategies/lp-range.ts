import type { Strategy } from "../types.ts";
import { barFor, CLIP_USD, defined, lpAdd, lpPositions, lpRemove, spotToken, venueFor } from "./common.ts";

export type LpRangeParams = { widthPct: number; rebalanceAt: number; amountUsd: number };
const defaults: LpRangeParams = { widthPct: 10, rebalanceAt: 0.8, amountUsd: CLIP_USD };

export const lpRange: Strategy<LpRangeParams> = {
  id: "lp-range",
  name: "LP range",
  description: "Provides Uniswap v4 liquidity in [P/(1+w), P(1+w)] around the price and recentres when |ln(P/centre)| passes rebalanceAt x the range's half-width in log terms, before the range goes idle. Simulation only in this version.",
  kind: "lp",
  defaults,
  warmup: 1,
  onEvent(ev, mkt, pf, params) {
    const m = barFor(ev);
    if (!m) return [];
    const p = { ...defaults, ...params };
    const mid = mkt.mid(m);
    const pair: [string, string] = ["USDC", spotToken(m)];
    const w = 1 + p.widthPct / 100;
    const venue = venueFor(pf, "spot");
    const add = (usd: number, why: string) => lpAdd(pair, mid / w, mid * w, Math.min(usd, p.amountUsd), why, venue);
    // The live range is read back from the position, so no state is kept between events.
    const pos = lpPositions(pf)[0];
    if (!pos) return defined([add(pf.cashUsd(), `open ±${p.widthPct}% range at ${mid.toFixed(2)}`)]);
    const lo = Number(pos.lowerPx), hi = Number(pos.upperPx);
    const drift = Math.abs(Math.log(mid / Math.sqrt(lo * hi)));
    if (!(drift > p.rebalanceAt * 0.5 * Math.log(hi / lo))) return [];
    const why = `price ${(drift * 100).toFixed(1)}% from the ${pos.lowerPx}-${pos.upperPx} centre: recentre`;
    return defined([lpRemove(pair, pos, why, venue), add(pos.usd, why)]);
  },
};
