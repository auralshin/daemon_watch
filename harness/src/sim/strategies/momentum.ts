import type { Action } from "../../core/types.ts";
import type { Bar, Strategy } from "../types.ts";
import { barFor, cancelAll, CLIP_USD, defined, history, ioc, perpSize, venueFor } from "./common.ts";

export type MomentumParams = { fast: number; slow: number; atrBars: number; atrMult: number; notionalUsd: number };
const defaults: MomentumParams = { fast: 12, slow: 48, atrBars: 14, atrMult: 3, notionalUsd: CLIP_USD };
// EMAs are seeded this many slow lengths back; the seed's weight is then about e^-8.
const SEED_LENGTHS = 4;

function averageTrueRange(bars: readonly Bar[], n: number): number {
  const tail = bars.slice(-n - 1);
  let sum = 0;
  for (let i = 1; i < tail.length; i++) {
    const { h, l } = tail[i];
    const pc = tail[i - 1].c;
    sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  return sum / (tail.length - 1);
}

export const momentum: Strategy<MomentumParams> = {
  id: "momentum",
  name: "Momentum (EMA cross)",
  description: "Goes long on a Hyperliquid perp when the fast EMA crosses above the slow EMA and short when it crosses below, with a trailing stop atrMult x ATR from the best price since the cross. Enters only on a cross, so a stop-out waits for the next one.",
  kind: "trend",
  defaults,
  warmup: SEED_LENGTHS * defaults.slow,
  onEvent(ev, mkt, pf, params) {
    const m = barFor(ev);
    if (!m) return [];
    const p = { ...defaults, ...params };
    const bars = history(mkt, m, SEED_LENGTHS * p.slow);
    if (!bars) return [];
    const af = 2 / (p.fast + 1);
    const as = 2 / (p.slow + 1);
    let f = bars[0].c, s = f;
    const dir = bars.map((b) => {
      f += af * (b.c - f);
      s += as * (b.c - s);
      return Math.sign(f - s);
    });
    const n = dir.length;
    const d = dir[n - 1];
    const mid = mkt.mid(m);
    const pos = perpSize(pf, m, mid);
    const out: (Action | undefined)[] = cancelAll(pf, m);
    const venue = venueFor(pf, "perp");
    const close = (why: string) => ioc(m, pos > 0 ? "sell" : "buy", Math.abs(pos), why, true, venue);

    if (pos !== 0 && Math.sign(pos) !== d) out.push(close("trend reversed"));
    if (d !== 0 && d !== dir[n - 2] && Math.sign(pos) !== d) {
      out.push(ioc(m, d > 0 ? "buy" : "sell", p.notionalUsd / mid, `EMA ${p.fast}/${p.slow} cross`, false, venue));
    } else if (pos !== 0 && Math.sign(pos) === d) {
      let k = n - 1;
      while (k > 0 && dir[k - 1] === d) k--;
      const since = bars.slice(k);
      const trail = p.atrMult * averageTrueRange(bars, p.atrBars);
      const stop = d > 0 ? Math.max(...since.map((b) => b.h)) - trail : Math.min(...since.map((b) => b.l)) + trail;
      const last = bars[n - 1].c;
      if (d > 0 ? last < stop : last > stop) out.push(close(`trailing stop ${stop.toFixed(2)}`));
    }
    return defined(out);
  },
};
