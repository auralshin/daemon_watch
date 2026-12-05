// Metamorphic tests: a backtest has no known correct answer, so these check how outputs must relate
// when the input changes in a known way.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../core/mandate.ts";
import type { Action } from "../core/types.ts";
import type { DataSpec, RunConfig, RunResult, Strategy } from "./types.ts";
import { Engine, runBacktest } from "./engine.ts";
import { SimClock } from "./clock.ts";
import { loadData, type Dataset } from "./data/load.ts";
import { schedule } from "./scenarios.ts";
import { dec } from "./venues/common.ts";

const mandate = loadMandate(new URL("../../mandate.json", import.meta.url));
const H = 3_600_000;

const synth = (o: Partial<Extract<DataSpec, { source: "synthetic" }>> = {}): Extract<DataSpec, { source: "synthetic" }> => ({ source: "synthetic", model: "gbm", market: "ETH", startPx: 3000, bars: 300, intervalMs: H, drift: 0, vol: 0.6, ...o });
const cfgOf = (strategy: Strategy, o: Partial<RunConfig> = {}): RunConfig => ({ seed: "seed-1", strategy: strategy.id, data: synth(), initialCashUsd: 100_000, feesBps: { taker: 4.5, maker: 1.5 }, enforceMandate: false, ...o });
async function run(strategy: Strategy, cfg: RunConfig, data?: Dataset): Promise<RunResult> {
  return runBacktest(cfg, { strategy, data: data ?? (await loadData(cfg.data, cfg.seed, { now: 0 })), mandate });
}
const perpSize = (pf: Parameters<Strategy["onEvent"]>[2]) => pf.positions().find((p) => p.venue === "hyperliquid")?.size ?? 0;
const order = (side: "buy" | "sell", size: number, extra: Record<string, unknown> = {}): Action => ({ venue: "hyperliquid", type: "order", market: "ETH", side, size: dec(size), orderType: "ioc", ...extra }) as Action;
const meta = { name: "test", description: "test", kind: "trend" as const };
// Small enough to pass the mandate (a full flip is $3,000 on $100,000, under auto-approve), so enforced runs really trade.
const SMALL = { frac: 0.015 };
const executed = (r: RunResult) => r.trades.filter((x) => x.status === "executed").length;

/** Long above the 10-bar mean, short below, sized as a share of equity: decisions depend only on prices and equity. */
const trend: Strategy = {
  ...meta, id: "t-trend", defaults: { frac: 0.5 }, warmup: 10,
  onEvent(ev, mkt, pf, p) {
    if (ev.kind !== "bar") return [];
    const mid = mkt.mid("ETH");
    const sma = mkt.history("ETH", 10).reduce((s, b) => s + b.c, 0) / 10;
    const want = ((mid > sma ? 1 : -1) * pf.equityUsd() * Number(p.frac)) / mid;
    const delta = want - perpSize(pf);
    return Math.abs(delta) * mid < 0.005 * pf.equityUsd() ? [] : [order(delta > 0 ? "buy" : "sell", Math.abs(delta))];
  },
};

/** A decision sequence fixed by time alone: taker round trips plus resting maker quotes. */
const fixed: Strategy = {
  ...meta, id: "t-fixed", defaults: {}, warmup: 1,
  onEvent(ev, mkt) {
    if (ev.kind !== "bar") return [];
    const i = Math.round(ev.t / H), mid = mkt.mid("ETH");
    const out: Action[] = [];
    if (i % 6 === 0) out.push(order("buy", 1));
    if (i % 6 === 3) out.push(order("sell", 1, { reduceOnly: true }));
    if (i % 4 === 0) out.push(order("buy", 0.5, { orderType: "alo", price: (mid * 0.997).toFixed(2) }));
    if (i % 4 === 2) out.push(order("sell", 0.5, { orderType: "alo", price: (mid * 1.003).toFixed(2) }));
    return out;
  },
};

describe("metamorphic: capital, fees, seeds, time", () => {
  it("doubling capital doubles PnL when fees, spread and impact are zero", async () => {
    for (const seed of ["a", "b", "c"]) {
      const base = cfgOf(trend, { seed, feesBps: { taker: 0, maker: 0 }, frictions: { halfSpreadBps: 0, impactMult: 0 } });
      const one = await run(trend, base);
      const two = await run(trend, { ...base, initialCashUsd: 200_000 });
      const pnl1 = one.equity.at(-1)!.v - 100_000, pnl2 = two.equity.at(-1)!.v - 200_000;
      assert.ok(one.metrics.trades > 10, "the strategy trades");
      assert.ok(Math.abs(pnl2 - 2 * pnl1) <= 1e-6 * Math.abs(pnl1) + 1e-6, `seed ${seed}: ${pnl2} vs 2 x ${pnl1}`);
      assert.ok(Math.abs(two.metrics.totalReturnPct - one.metrics.totalReturnPct) < 1e-6);
    }
  });

  it("with square-root impact, doubling capital earns less than double", async () => {
    const base = cfgOf(trend, { seed: "a", feesBps: { taker: 0, maker: 0 }, frictions: { halfSpreadBps: 0, impactMult: 50 } });
    const one = await run(trend, base);
    const two = await run(trend, { ...base, initialCashUsd: 200_000 });
    assert.ok(two.equity.at(-1)!.v - 200_000 < 2 * (one.equity.at(-1)!.v - 100_000));
  });

  it("a higher fee never raises final equity for a fixed decision sequence", async () => {
    for (const seed of ["a", "b"]) {
      const finals: number[] = [];
      for (const [taker, maker] of [[0, 0], [1, 0.5], [4.5, 1.5], [10, 5]]) {
        const r = await run(fixed, cfgOf(fixed, { seed, initialCashUsd: 1_000_000, feesBps: { taker, maker } }));
        assert.ok(r.metrics.trades > 20);
        finals.push(r.equity.at(-1)!.v);
      }
      for (let i = 1; i < finals.length; i++) assert.ok(finals[i] <= finals[i - 1] + 1e-9, `seed ${seed}: ${finals.join(" > ")}`);
      assert.ok(finals[3] < finals[0]);
    }
  });

  it("the same seed gives identical results; a different seed gives a different path", async () => {
    const cfg = cfgOf(trend, { enforceMandate: true, params: SMALL, data: synth({ model: "merton" }), scenarios: [{ id: "flash-crash", at: 0.5 }, { id: "liquidity-vanish", at: 0.7 }] });
    const a = await run(trend, cfg), b = await run(trend, cfg);
    assert.ok(executed(a) > 10);
    assert.deepEqual(a, b);
    const c = await run(trend, { ...cfg, seed: "seed-2" });
    assert.notEqual(c.dataHash, a.dataHash);
    assert.notDeepEqual(c.equity, a.equity);
    // Clips above the auto-approve size are held for a human who never comes; the replay is still exact.
    const held = { ...cfg, params: { frac: 0.05 } };
    const h1 = await run(trend, held), h2 = await run(trend, held);
    assert.ok((h1.gateRejections["4 approval"] ?? 0) > 0);
    assert.deepEqual(h1, h2);
  });

  it("shifting all timestamps by whole days changes nothing but the timestamps", async () => {
    const cfg = cfgOf(trend, { enforceMandate: true, params: SMALL, scenarios: [{ id: "funding-spike", at: 0.4 }] });
    const data = await loadData(cfg.data, cfg.seed, { now: 0 });
    const d = 7 * 24 * H;
    const shifted: Dataset = { ...data, start: data.start - d, end: data.end - d, bars: data.bars.map((b) => ({ ...b, t: b.t - d })), funding: data.funding.map((f) => ({ ...f, t: f.t - d })) };
    const a = await run(trend, cfg, data), b = await run(trend, cfg, shifted);
    assert.ok(executed(a) > 10);
    assert.deepEqual(b.equity.map((p) => p.v), a.equity.map((p) => p.v));
    assert.deepEqual(b.trades.map(({ t, ...x }) => ({ ...x, t: t + d })), a.trades);
  });

  it("no look-ahead: everything up to t is identical whether the data ends at t or later", async () => {
    const cfg = cfgOf(trend, { enforceMandate: true, params: SMALL });
    const full = await loadData(cfg.data, cfg.seed, { now: 0 });
    const k = 180, end = full.bars[k - 1].t + full.intervalMs;
    const cut: Dataset = { ...full, end, bars: full.bars.slice(0, k), funding: full.funding.filter((f) => f.t <= end) };
    const a = await run(trend, cfg, full), b = await run(trend, cfg, cut);
    assert.ok(executed(b) > 10);
    assert.deepEqual(b.equity, a.equity.filter((p) => p.t <= end));
    assert.deepEqual(b.trades.filter((x) => x.t < end), a.trades.filter((x) => x.t < end));
  });
});

describe("metamorphic: USDC cash under a depeg", () => {
  const idle: Strategy = { ...meta, id: "t-idle", defaults: {}, warmup: 1, onEvent: () => [] };
  const depegCfg = (s: Strategy) => cfgOf(s, { data: synth({ bars: 100 }), scenarios: [{ id: "depeg", at: 0 }] });

  it("an idle cash book loses the depeg on its cash", async () => {
    const r = await run(idle, depegCfg(idle));
    const start = r.equity[0].t;
    const trough = r.equity.find((p) => p.t === start + 6 * H)!;
    assert.ok(Math.abs(trough.v - 100_000 * 0.92) < 1e-6, `${trough.v}`);
  });

  it("supplying USDC in the trough and withdrawing it after the recovery earns only interest", async () => {
    let start = 0;
    const roundTrip: Strategy = {
      ...meta, id: "t-usdc-trip", defaults: {}, warmup: 1,
      onEvent(ev, mkt) {
        if (ev.kind !== "bar") return [];
        start ||= ev.t - (mkt.history("ETH", 1000).length - 1) * H;
        if (ev.t === start + 6 * H) return [{ venue: "aave-v3", type: "supply", asset: "USDC", amount: "99000" }];
        if (ev.t === start + 70 * H) return [{ venue: "aave-v3", type: "withdraw", asset: "USDC", amount: "max" }];
        return [];
      },
    };
    const trip = await run(roundTrip, depegCfg(roundTrip));
    const still = await run(idle, depegCfg(idle));
    assert.equal(trip.trades.filter((x) => x.status === "executed").length, 2);
    const gain = trip.equity.at(-1)!.v - still.equity.at(-1)!.v;
    assert.ok(gain > 0 && gain < 100, `round trip gained ${gain}`);
  });
});

/** Keeps a 3x long of about $9,000 on $10,000, in clips under the auto-approve size. */
const longOn = (market: string): Strategy => ({
  ...meta, id: "t-long", defaults: {}, warmup: 1,
  onEvent(ev, mkt, pf) {
    if (ev.kind !== "bar") return [];
    const mid = mkt.mid(market), notional = perpSize(pf) * mid;
    if (notional > 8500) return [];
    return [{ venue: "hyperliquid", type: "leverage", market, leverage: 3 }, order("buy", Math.min(3000, 9000 - notional) / mid, { market })];
  },
});
const alwaysLong = longOn("ETH");

/** Largest trailing-24h drawdown of an equity curve, in percent (plain O(n^2) reference). */
function maxDd24(eq: { t: number; v: number }[]): number {
  let worst = 0;
  for (let i = 0; i < eq.length; i++) {
    let peak = eq[i].v;
    for (let j = i; j >= 0 && eq[j].t >= eq[i].t - 24 * H; j--) peak = Math.max(peak, eq[j].v);
    worst = Math.max(worst, ((peak - eq[i].v) / peak) * 100);
  }
  return worst;
}

describe("metamorphic: the mandate's guarantees", () => {
  const crash = (s: Strategy) => cfgOf(s, { seed: "bk", initialCashUsd: 10_000, enforceMandate: true, data: synth({ bars: 200 }), scenarios: [{ id: "flash-crash", at: 0.5 }] });

  it("the breaker only blocks, as live: a held book is identical enforced and ungated through a crash that trips it", async () => {
    const hold: Strategy = { ...meta, id: "t-hold", defaults: {}, warmup: 1, onEvent: (ev, mkt, pf) => (ev.kind === "bar" && perpSize(pf) === 0 ? [order("buy", 3000 / mkt.mid("ETH"))] : []) };
    const r = await run(hold, crash(hold));
    assert.ok(maxDd24(r.equity) > mandate.mandate.portfolio.max_drawdown_24h_pct, "the crash trips the breaker");
    assert.deepEqual(r.equity, r.baseline);
  });

  it("a tripped breaker refuses new risk and lets reduce-only exits through", async () => {
    const inOut: Strategy = {
      ...meta, id: "t-in-out", defaults: {}, warmup: 1,
      onEvent(ev, mkt, pf) {
        if (ev.kind !== "bar") return [];
        const mid = mkt.mid("ETH");
        return perpSize(pf) === 0 ? [order("buy", 3000 / mid)] : [order("buy", 300 / mid), order("sell", 300 / mid, { reduceOnly: true })];
      },
    };
    const r = await run(inOut, crash(inOut));
    const tripped = r.trades.filter((x) => x.status === "rejected" && /breaker/.test(x.blockedGate?.detail ?? ""));
    assert.ok(tripped.length > 0);
    assert.ok(tripped.every((x) => x.action.type === "order" && !x.action.reduceOnly));
    assert.ok(tripped.some((b) => r.trades.some((x) => x.t === b.t && x.status === "executed" && x.action.type === "order" && x.action.reduceOnly)), "an exit passed while tripped");
  });

  it("while the oracle is stale there are zero new risk-increasing fills", async () => {
    /** Cycles a small long: taker buys plus a resting bid, flattening once above $2,000. */
    const cycler: Strategy = {
      ...meta, id: "t-cycle", defaults: {}, warmup: 1,
      onEvent(ev, mkt, pf) {
        if (ev.kind !== "bar") return [];
        const mid = mkt.mid("ETH"), size = perpSize(pf);
        if (size * mid > 2000) return [order("sell", size, { reduceOnly: true })];
        return [order("buy", 500 / mid), order("buy", 500 / mid, { orderType: "alo", price: (mid * 0.999).toFixed(2) })];
      },
    };
    const cfg = cfgOf(cycler, { seed: "stale", initialCashUsd: 50_000, enforceMandate: true, data: synth({ bars: 400, intervalMs: H / 4 }), scenarios: [{ id: "oracle-stale", at: 0.5 }] });
    const data = await loadData(cfg.data, cfg.seed, { now: 0 });
    const [w] = schedule(cfg.scenarios, data.start, data.end, data.intervalMs);
    const r = await run(cycler, cfg, data);
    const increasing = (x: RunResult["trades"][number], from: number, to: number) => x.t >= from && x.t < to && x.status === "executed" && x.action.type === "order" && !x.action.reduceOnly;
    assert.equal(r.trades.filter((x) => increasing(x, w.start, w.end)).length, 0);
    assert.ok(r.trades.some((x) => increasing(x, w.start - 4 * H, w.start)), "risk-increasing fills happen before the window");
    assert.ok((r.gateRejections["4 risk"] ?? 0) > 0, "gate 4 failed closed");
    assert.deepEqual(r.scenarioMarkers.map((m) => m.phase), ["start", "end"]);
    // The ungated run keeps filling through the window.
    const base = await run(cycler, { ...cfg, enforceMandate: false }, data);
    assert.ok(base.trades.filter((x) => increasing(x, w.start, w.end)).length > 0);
  });

  it("the breaker warns at the same share of the limit as the live portfolio", async () => {
    const idle: Strategy = { ...meta, id: "t-idle", defaults: {}, warmup: 0, onEvent: () => [] };
    const e = new Engine({ seed: "b", strategy: idle, params: {}, market: "ETH", intervalMs: H, initialCashUsd: 100_000, feesBps: { taker: 0, maker: 0 }, enforceMandate: false, mandate, clock: new SimClock(Date.UTC(2026, 5, 1)), env: "sim" });
    e.recordEquity();
    const max = mandate.mandate.portfolio.max_drawdown_24h_pct;
    const at = async (share: number) => ((e.ledger.cash = 100_000 * (1 - (share * max) / 100)), (await e.portfolio()).risk.breaker);
    assert.equal(await at(0.6), "ok");
    assert.equal(await at(0.8), "warn");
    assert.equal(await at(1.05), "tripped");
  });

  it("every gate rejection is counted by gate, and blocked trades carry their gate", async () => {
    const r = await run(alwaysLong, cfgOf(alwaysLong, { seed: "dd-1", initialCashUsd: 10_000, enforceMandate: true, data: synth({ bars: 600, drift: -8, vol: 0.4 }) }));
    const blocked = r.trades.filter((x) => x.status === "rejected" || x.status === "needs-approval");
    assert.equal(Object.values(r.gateRejections).reduce((s, n) => s + n, 0), blocked.length);
    assert.ok(blocked.every((x) => x.blockedGate && !x.blockedGate.pass));
  });
});
