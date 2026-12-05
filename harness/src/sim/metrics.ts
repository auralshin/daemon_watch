import type { Metrics } from "./types.ts";
import { YEAR_MS } from "./data/synthetic.ts";

export type TradeStats = { closed: number[]; trades: number; turnoverUsd: number; feesUsd: number; fundingUsd: number; lpFeesUsd?: number; lvrUsd?: number };

/** Equity sampled at bar closes. Risk-free rate 0. Profit factor is Infinity with gains and no losses (JSON: null). */
export function computeMetrics(equity: readonly { t: number; v: number }[], intervalMs: number, s: TradeStats, exposureTimePct: number): Metrics {
  const n = equity.length;
  const e0 = n ? equity[0].v : 0, en = n ? equity[n - 1].v : 0;
  const r: number[] = [];
  for (let i = 1; i < n; i++) r.push(equity[i - 1].v > 0 ? equity[i].v / equity[i - 1].v - 1 : 0);
  const N = YEAR_MS / intervalMs;
  const mean = r.length ? r.reduce((a, x) => a + x, 0) / r.length : 0;
  const sd = r.length > 1 ? Math.sqrt(r.reduce((a, x) => a + (x - mean) ** 2, 0) / (r.length - 1)) : 0;
  const down = r.length ? Math.sqrt(r.reduce((a, x) => a + Math.min(0, x) ** 2, 0) / r.length) : 0;
  let peak = -Infinity, mdd = 0;
  for (const p of equity) {
    peak = Math.max(peak, p.v);
    if (peak > 0) mdd = Math.max(mdd, 1 - p.v / peak);
  }
  const years = n > 1 ? (equity[n - 1].t - equity[0].t) / YEAR_MS : 0;
  // No samples yet (paper before its first candles): nothing has happened, so no return.
  const growth = n === 0 ? 1 : e0 > 0 ? en / e0 : 0;
  const cagr = years > 0 ? (growth > 0 ? growth ** (1 / years) - 1 : -1) : 0;
  const wins = s.closed.filter((x) => x > 0);
  const gain = wins.reduce((a, x) => a + x, 0);
  const loss = -s.closed.filter((x) => x < 0).reduce((a, x) => a + x, 0);
  return {
    totalReturnPct: (growth - 1) * 100,
    cagrPct: cagr * 100,
    volAnnPct: sd * Math.sqrt(N) * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(N) : 0,
    sortino: down > 0 ? (mean / down) * Math.sqrt(N) : 0,
    maxDrawdownPct: mdd * 100,
    calmar: mdd > 0 ? cagr / mdd : 0,
    winRatePct: s.closed.length ? (wins.length / s.closed.length) * 100 : 0,
    profitFactor: loss > 0 ? gain / loss : gain > 0 ? Number.POSITIVE_INFINITY : 0,
    trades: s.trades,
    turnoverUsd: s.turnoverUsd,
    feesUsd: s.feesUsd,
    fundingUsd: s.fundingUsd,
    exposureTimePct,
    ...(s.lpFeesUsd || s.lvrUsd ? { lpFeesUsd: s.lpFeesUsd ?? 0, lvrUsd: s.lvrUsd ?? 0 } : {}),
  };
}

/** Running drawdown from the high-water mark, in percent (positive numbers). */
export function drawdownCurve(equity: readonly { t: number; v: number }[]): { t: number; v: number }[] {
  let peak = -Infinity;
  return equity.map((p) => {
    peak = Math.max(peak, p.v);
    return { t: p.t, v: peak > 0 ? (1 - p.v / peak) * 100 : 0 };
  });
}
