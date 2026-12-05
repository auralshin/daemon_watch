import type { Strategy } from "../types.ts";
import { barFor, CLIP_USD, defined, ioc, perpSize, spotSize, spotToken, swap, venueFor } from "./common.ts";

export type FundingCarryParams = { notionalUsd: number; entryApr: number; exitApr: number; rebalancePct: number };
const defaults: FundingCarryParams = { notionalUsd: CLIP_USD, entryApr: 0.1, exitApr: 0, rebalancePct: 5 };

export const fundingCarry: Strategy<FundingCarryParams> = {
  id: "funding-carry",
  name: "Funding carry",
  description: "Delta-neutral: buy spot on Uniswap v4 when annualised funding is above entryApr, then short the same notional of the Hyperliquid perp on the next bar; unwind both legs below exitApr; re-hedge the perp when net delta drifts past rebalancePct of notional.",
  kind: "carry",
  defaults,
  warmup: 1,
  onEvent(ev, mkt, pf, params) {
    const m = barFor(ev);
    if (!m) return [];
    const p = { ...defaults, ...params };
    const mid = mkt.mid(m);
    const apr = mkt.fundingRateHourly(m) * 24 * 365;
    if (!Number.isFinite(apr) || !(mid > 0)) return [];
    const token = spotToken(m);
    const perp = perpSize(pf, m, mid);
    const spot = spotSize(pf, token, mid);
    const why = `funding ${(apr * 100).toFixed(1)}% APR`;
    const perpVenue = venueFor(pf, "perp"), spotVenue = venueFor(pf, "spot");

    if (perp === 0 && spot === 0) {
      if (!(apr > p.entryApr)) return [];
      // Spot first: the re-hedge below adds the short once spot is held, so a refused swap never leaves a lone short to churn.
      return defined([swap("USDC", token, p.notionalUsd, `${why}: long spot leg`, spotVenue)]);
    }
    if (apr < p.exitApr) {
      return defined([
        perp !== 0 ? ioc(m, perp > 0 ? "sell" : "buy", Math.abs(perp), `${why}: close perp leg`, true, perpVenue) : undefined,
        spot > 0 ? swap(token, "USDC", spot, `${why}: close spot leg`, spotVenue) : undefined,
      ]);
    }
    const net = spot + perp;
    if (Math.abs(net) * mid <= (p.rebalancePct / 100) * p.notionalUsd) return [];
    // Buying back part of the short is reduce-only; selling adds to the hedge.
    const reduce = net < 0 && perp < 0 && -net <= -perp;
    return defined([ioc(m, net > 0 ? "sell" : "buy", Math.abs(net), `net delta ${(net * mid).toFixed(0)} USD: re-hedge`, reduce, perpVenue)]);
  },
};
