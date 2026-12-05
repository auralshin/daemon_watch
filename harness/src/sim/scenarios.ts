// Black-swan overlays. Each transforms the base path and venue conditions at event time;
// strategies only ever see the transformed market.
import type { ScenarioId, ScenarioInfo } from "./types.ts";

const H = 3_600_000;

export type Overlay = {
  priceMult: number;
  spreadMult: number;
  depthMult: number;
  fundingHourly?: number;
  oracleStale: boolean;
  usdcPx: number;
  /** Lending protocol oracle vs market for volatile collateral (CAPO offset). */
  lendingOracleMult: number;
};

type Def = ScenarioInfo & {
  durationMs: number;
  /** Persists its final value after the scenario ends. */
  price?: (e: number) => number;
  usdc?: (e: number) => number;
  spreadMult?: number;
  depthMult?: number;
  fundingHourly?: number;
  oracleStale?: boolean;
  lendingOracleMult?: number;
  /** Applies at the next bar open, so the move has no intermediate prints. */
  gap?: boolean;
};

/** Log-linear path through (time, multiplier) knots, starting at (0, 1). */
function knots(points: [number, number][]): (e: number) => number {
  return (e) => {
    let [t0, m0] = [0, 1];
    for (const [t1, m1] of points) {
      if (e <= t1) return Math.exp(Math.log(m0) + ((Math.log(m1) - Math.log(m0)) * (e - t0)) / (t1 - t0));
      [t0, m0] = [t1, m1];
    }
    return m0;
  };
}

const linear = (points: [number, number][]) => (e: number) => {
  let [t0, v0] = [0, 1];
  for (const [t1, v1] of points) {
    if (e <= t1) return v0 + ((v1 - v0) * (e - t0)) / (t1 - t0);
    [t0, v0] = [t1, v1];
  }
  return v0;
};

export const SCENARIOS: Record<ScenarioId, Def> = {
  "flash-crash": {
    id: "flash-crash",
    name: "Flash crash",
    description: "-35% in one hour (front-loaded), half recovered over 6h; spreads x5, depth /5, funding -0.3%/h.",
    durationMs: 7 * H,
    price: (e) => (e <= H ? Math.exp(Math.log(0.65) * (1 - (1 - e / H) ** 2)) : knots([[H, 0.65], [7 * H, 0.825]])(e)),
    spreadMult: 5,
    depthMult: 0.2,
    fundingHourly: -0.003,
  },
  depeg: {
    id: "depeg",
    name: "USDC depeg",
    description: "USDC 1 -> 0.92 over 3h, holds 12h, recovers to 1.00 over 48h. Hits lending values and USDC pool prices.",
    durationMs: 63 * H,
    // Ends at par: a tail held at 0.995 would sit past a 50 bps pool-vs-oracle limit for the rest of the run.
    usdc: linear([[3 * H, 0.92], [15 * H, 0.92], [63 * H, 1]]),
  },
  "funding-spike": {
    id: "funding-spike",
    name: "Funding spike",
    description: "Funding pinned at the +0.5%/h cap for 8h: longs pay 4% of notional.",
    durationMs: 8 * H,
    fundingHourly: 0.005,
  },
  "liquidity-vanish": {
    id: "liquidity-vanish",
    name: "Liquidity vanishes",
    description: "Spreads x10 and book and pool depth /10 for 6h.",
    durationMs: 6 * H,
    spreadMult: 10,
    depthMult: 0.1,
  },
  "oracle-stale": {
    id: "oracle-stale",
    name: "Oracle stale",
    description: "Oracle timestamps freeze for 2h while the market falls 15% in 30 min. Risk-increasing checks must fail closed.",
    durationMs: 2 * H,
    price: knots([[0.5 * H, 0.85]]),
    oracleStale: true,
  },
  "gap-through-stops": {
    id: "gap-through-stops",
    name: "Gap through stops",
    description: "-12% between two bars with no prints in between: stops fill at the gap, resting bids fill through.",
    durationMs: H,
    price: () => 0.88,
    gap: true,
  },
  "oct-10-cascade": {
    id: "oct-10-cascade",
    name: "Oct-10 cascade",
    description: "2025-10-10 style liquidation cascade: -20% in three waves over 90 min, makers pull depth (spread x8, depth /10), funding -0.2%/h, partial recovery to -10% over 12h.",
    durationMs: 13.5 * H,
    price: knots([[0.5 * H, 0.93], [H, 0.86], [1.5 * H, 0.8], [13.5 * H, 0.9]]),
    spreadMult: 8,
    depthMult: 0.1,
    fundingHourly: -0.002,
  },
  "capo-oracle-offset": {
    id: "capo-oracle-offset",
    name: "CAPO oracle offset",
    description: "2026-03-10 style: the lending oracle prices volatile collateral 2.85% below market for 6h, so near-threshold borrowers are liquidated.",
    durationMs: 6 * H,
    lendingOracleMult: 1 - 0.0285,
  },
};

export const scenarioList = (): ScenarioInfo[] => Object.values(SCENARIOS).map(({ id, name, description }) => ({ id, name, description }));

export type ActiveScenario = { id: ScenarioId; start: number; end: number };

/** Resolves `at` (epoch ms, or a fraction in [0, 1] of the run) and snaps gaps to a bar open. */
export function schedule(list: { id: ScenarioId; at: number }[] | undefined, start: number, end: number, intervalMs: number): ActiveScenario[] {
  return (list ?? []).map(({ id, at }) => {
    const def = SCENARIOS[id];
    if (!def) throw new Error(`unknown scenario ${id}`);
    if (!Number.isFinite(at)) throw new Error(`scenario ${id}: at must be a number`);
    let s = at >= 0 && at <= 1 ? start + at * (end - start) : at;
    s = def.gap ? start + Math.ceil((s - start) / intervalMs) * intervalMs : Math.round(s);
    return { id, start: s, end: s + def.durationMs };
  });
}

export function overlayAt(active: readonly ActiveScenario[], t: number): Overlay {
  const o: Overlay = { priceMult: 1, spreadMult: 1, depthMult: 1, oracleStale: false, usdcPx: 1, lendingOracleMult: 1 };
  for (const a of active) {
    if (t < a.start) continue;
    const d = SCENARIOS[a.id];
    const e = Math.min(t - a.start, d.durationMs);
    if (d.price) o.priceMult *= d.price(e);
    if (d.usdc) o.usdcPx *= d.usdc(e);
    if (t >= a.end) continue;
    o.spreadMult *= d.spreadMult ?? 1;
    o.depthMult *= d.depthMult ?? 1;
    if (d.fundingHourly !== undefined) o.fundingHourly = d.fundingHourly;
    if (d.oracleStale) o.oracleStale = true;
    o.lendingOracleMult *= d.lendingOracleMult ?? 1;
  }
  return o;
}
