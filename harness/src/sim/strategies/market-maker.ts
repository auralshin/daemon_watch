import type { Action } from "../../core/types.ts";
import type { Strategy } from "../types.ts";
import { alo, barFor, closes, defined, logReturns, MAX_PERP_NOTIONAL_USD, meanStd, perpSize, venueFor } from "./common.ts";

export type MarketMakerParams = {
  gamma: number;
  kappa: number;
  horizonBars: number;
  volLookback: number;
  maxInventoryUsd: number;
  maxLots: number;
  minHalfSpreadBps: number;
  requoteBps: number;
};
// gamma and kappa are in units where mid = 1 and inventory is in lots (sim.md section 5 calibration).
const defaults: MarketMakerParams = {
  gamma: 5,
  kappa: 3000,
  horizonBars: 1,
  volLookback: 48,
  maxInventoryUsd: MAX_PERP_NOTIONAL_USD,
  maxLots: 10,
  minHalfSpreadBps: 2,
  requoteBps: 2,
};

/**
 * Avellaneda-Stoikov: reservation r = s - q*gamma*sigma^2*tau, total spread gamma*sigma^2*tau + (2/gamma)*ln(1 + gamma/kappa).
 * Computed at mid = 1 (sigma is a fraction per bar, tau in bars, q in lots), then scaled to the price.
 */
export function asQuotes(p: { mid: number; q: number; gamma: number; kappa: number; sigma: number; tau: number; minHalfSpread: number }) {
  const risk = p.gamma * p.sigma * p.sigma * p.tau;
  const r = 1 - p.q * risk;
  const half = Math.max((risk + (2 / p.gamma) * Math.log1p(p.gamma / p.kappa)) / 2, p.minHalfSpread);
  return { reservation: p.mid * r, halfSpread: p.mid * half, bid: p.mid * (r - half), ask: p.mid * (r + half) };
}

export const marketMaker: Strategy<MarketMakerParams> = {
  id: "avellaneda-stoikov",
  name: "Market maker (Avellaneda-Stoikov)",
  description: "Quotes post-only (ALO) bid and ask on a Hyperliquid perp around an inventory-skewed reservation price. One lot = maxInventoryUsd / maxLots; the side that would push inventory past the mandate cap is not quoted. Requotes only when a quote moves more than requoteBps.",
  kind: "market-making",
  defaults,
  warmup: defaults.volLookback + 1,
  onEvent(ev, mkt, pf, params) {
    const m = barFor(ev);
    if (!m) return [];
    const p = { ...defaults, ...params };
    const cs = closes(mkt, m, p.volLookback + 1);
    if (!cs) return [];
    const mid = mkt.mid(m);
    const lotUsd = p.maxInventoryUsd / p.maxLots;
    const pos = perpSize(pf, m, mid);
    const q = (pos * mid) / lotUsd;
    const quote = asQuotes({ mid, q, gamma: p.gamma, kappa: p.kappa, sigma: meanStd(logReturns(cs)).sd, tau: p.horizonBars, minHalfSpread: p.minHalfSpreadBps / 10_000 });
    const hs = mkt.halfSpreadBps(m) / 10_000;
    const lot = lotUsd / mid;
    const why = `A-S q=${q.toFixed(2)} lots, r=${quote.reservation.toFixed(2)}`;
    const venue = venueFor(pf, "perp");
    // Never cross the simulated touch (ALO would be rejected); the reducing side is reduce-only so it survives the breaker.
    const targets = defined([
      q + 1 <= p.maxLots ? alo(m, "buy", lot, Math.min(quote.bid, mid * (1 - hs)), why, pos < 0 && lot <= -pos, venue) : undefined,
      q - 1 >= -p.maxLots ? alo(m, "sell", lot, Math.max(quote.ask, mid * (1 + hs)), why, pos > 0 && lot <= pos, venue) : undefined,
    ]).filter((o) => (o.side === "buy" ? Number(o.price) < mid : Number(o.price) > mid));

    const cancels: Action[] = [];
    for (const o of pf.openOrders()) {
      if (o.market !== m) continue;
      const i = targets.findIndex((t) => t.side === o.side && Math.abs(o.px - Number(t.price)) <= (p.requoteBps / 10_000) * o.px);
      if (i >= 0) targets.splice(i, 1);
      else cancels.push({ venue, type: "cancel", market: m, cloid: o.cloid });
    }
    return [...cancels, ...targets];
  },
};
