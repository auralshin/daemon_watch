import type { Action } from "../../core/types.ts";
import type { Strategy } from "../types.ts";
import { aloAtTouch, barFor, cancelAll, CLIP_USD, closes, defined, ioc, meanStd, perpSize, venueFor } from "./common.ts";

export type MeanReversionParams = { lookback: number; entryZ: number; exitZ: number; stopZ: number; notionalUsd: number; maker: boolean };
const defaults: MeanReversionParams = { lookback: 48, entryZ: 2, exitZ: 0.5, stopZ: 3.5, notionalUsd: CLIP_USD, maker: true };

export const meanReversion: Strategy<MeanReversionParams> = {
  id: "mean-reversion",
  name: "Mean reversion",
  description: "Fades the log price when its rolling z-score passes ±entryZ on a Hyperliquid perp, exits near the mean, stops out past ±stopZ. Entries and exits are post-only at the touch; stops are reduce-only IOC.",
  kind: "mean-reversion",
  defaults,
  warmup: defaults.lookback,
  onEvent(ev, mkt, pf, params) {
    const m = barFor(ev);
    if (!m) return [];
    const p = { ...defaults, ...params };
    const cs = closes(mkt, m, p.lookback);
    if (!cs) return [];
    const { mean, sd } = meanStd(cs.map(Math.log));
    if (!(sd > 0)) return [];
    const z = (Math.log(cs[cs.length - 1]) - mean) / sd;
    const mid = mkt.mid(m);
    const pos = perpSize(pf, m, mid);
    const why = `z=${z.toFixed(2)}`;
    const venue = venueFor(pf, "perp");
    const order = (side: "buy" | "sell", size: number, note: string, reduceOnly = false) =>
      p.maker ? aloAtTouch(mkt, m, side, size, `${why} ${note}`, reduceOnly, venue) : ioc(m, side, size, `${why} ${note}`, reduceOnly, venue);
    // Requote every bar: anything still resting is stale.
    const out: (Action | undefined)[] = cancelAll(pf, m);
    if (pos === 0) {
      // The band excludes |z| >= stopZ, so a stop-out does not re-enter on the next bar.
      if (z <= -p.entryZ && z > -p.stopZ) out.push(order("buy", p.notionalUsd / mid, "entry"));
      else if (z >= p.entryZ && z < p.stopZ) out.push(order("sell", p.notionalUsd / mid, "entry"));
    } else {
      const side = pos > 0 ? "sell" : "buy";
      const against = pos > 0 ? z : -z;
      if (against <= -p.stopZ) out.push(ioc(m, side, Math.abs(pos), `${why} stop`, true, venue));
      else if (against >= -p.exitZ) out.push(order(side, Math.abs(pos), "exit", true));
    }
    return defined(out);
  },
};
