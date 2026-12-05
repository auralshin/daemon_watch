// Paper trading: wall clock, live Hyperliquid candles and funding, simulated fills, the real gates.
import { randomBytes } from "node:crypto";
import { wallClock, type Clock } from "../core/types.ts";
import type { PaperConfig, PaperHandle, Strategy } from "./types.ts";
import { Engine, mergeParams, type LoadedMandate } from "./engine.ts";
import { hlCandles, hlFunding, INTERVAL_MS, type FetchJson, type HlInterval } from "./data/hyperliquid.ts";

const HOUR = 3_600_000;
const MAX_POLL_MS = 60_000;

/** Largest Hyperliquid candle interval that fits in intervalMs. */
export function pickInterval(intervalMs: number): HlInterval {
  const fit = (Object.entries(INTERVAL_MS) as [HlInterval, number][]).filter(([, ms]) => ms <= intervalMs);
  if (!fit.length) throw new Error("intervalMs must be at least 60000");
  return fit[fit.length - 1][0];
}

export type PaperDeps = {
  strategy: Strategy;
  mandate: LoadedMandate;
  clock?: Clock;
  fetchJson?: FetchJson;
  /** Runs fn every ms; returns a cancel function. */
  every?: (fn: () => void, ms: number) => () => void;
};

export function startPaper(cfg: PaperConfig, onUpdate: ((h: PaperHandle) => void) | undefined, deps: PaperDeps): PaperHandle {
  const clock = deps.clock ?? wallClock;
  const interval = pickInterval(cfg.intervalMs);
  const step = INTERVAL_MS[interval];
  const engine = new Engine({
    seed: cfg.seed, strategy: deps.strategy, params: mergeParams(deps.strategy.defaults, cfg.params), market: cfg.market, intervalMs: step,
    initialCashUsd: cfg.initialCashUsd, feesBps: cfg.feesBps, frictions: cfg.frictions, enforceMandate: cfg.enforceMandate, mandate: deps.mandate, clock, env: "paper", venues: cfg.venues,
  });
  let running = true, busy = false, error: string | undefined;
  let lastBar = -1, lastFunding = clock.now();

  async function tick(): Promise<void> {
    if (!running || busy) return;
    busy = true;
    try {
      const now = clock.now();
      const hl = { now, fetchJson: deps.fetchJson };
      const from = lastBar < 0 ? now - (deps.strategy.warmup + 2) * step : lastBar + step;
      if (now - from >= step) {
        const bars = await hlCandles(cfg.market, interval, from, now, hl);
        // History before the start, and bars missed in a gap (sleep, outage), are warm-up only: never trade on prices that are already gone.
        if (lastBar < 0) {
          engine.seed(bars);
          engine.recordEquity();
        } else if (bars.length) {
          engine.seed(bars.slice(0, -1));
          await engine.open(bars[bars.length - 1]);
          await engine.close();
        }
        if (bars.length) lastBar = bars[bars.length - 1].t;
      }
      if (now - lastFunding >= HOUR) {
        const rows = await hlFunding(cfg.market, lastFunding, now, hl);
        for (const f of rows) engine.funding(f.t, f.rateHourly);
        if (rows.length) lastFunding = rows[rows.length - 1].t + 1;
      }
      error = undefined;
    } catch (e) {
      error = (e as Error).message.slice(0, 300);
    } finally {
      busy = false;
    }
    if (running) onUpdate?.(handle);
  }

  const every = deps.every ?? ((fn, ms) => {
    const h = setInterval(fn, ms);
    return () => clearInterval(h);
  });
  const cancel = every(() => void tick(), Math.min(step, MAX_POLL_MS));
  const handle: PaperHandle = {
    // Unguessable: the id is the only handle on a session.
    id: `paper-${randomBytes(8).toString("hex")}`,
    stop() {
      running = false;
      cancel();
    },
    snapshot: () => ({ equity: [...engine.equity], trades: engine.trades.slice(-1000), metrics: engine.metrics(), running, ...(error ? { error } : {}) }),
  };
  void tick();
  return handle;
}
