import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionSchema } from "../../core/pipeline.ts";
import { loadMandate } from "../../core/mandate.ts";
import type { Action, LendingAction, LpAction, PerpOrderAction, SwapAction } from "../../core/types.ts";
import type { Bar, MarketView, PortfolioView, SimEvent, SimPosition, Strategy } from "../types.ts";
import { strategies } from "./index.ts";
import { meanReversion } from "./mean-reversion.ts";
import { momentum } from "./momentum.ts";
import { fundingCarry } from "./funding-carry.ts";
import { asQuotes, marketMaker } from "./market-maker.ts";
import { lpRange } from "./lp-range.ts";
import { lendingLoop } from "./lending-loop.ts";

const { mandate } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const H = 3_600_000;

function bars(cs: number[]): Bar[] {
  return cs.map((c, i) => ({ t: i * H, o: i ? cs[i - 1] : c, h: c * 1.001, l: c * 0.999, c, v: 1 }));
}

function market(cs: number[], o: { funding?: number; halfSpreadBps?: number } = {}): { mkt: MarketView; ev: SimEvent } {
  const bs = bars(cs);
  const last = bs[bs.length - 1];
  const mkt: MarketView = {
    now: () => last.t,
    markets: () => ["ETH"],
    last: (m) => (m === "ETH" ? last : undefined),
    history: (m, n) => (m === "ETH" ? bs.slice(Math.max(0, bs.length - n)) : []),
    mid: () => last.c,
    fundingRateHourly: () => o.funding ?? 0,
    halfSpreadBps: () => o.halfSpreadBps ?? 1,
  };
  return { mkt, ev: { kind: "bar", t: last.t, market: "ETH", bar: last } };
}

type Order = ReturnType<PortfolioView["openOrders"]>[number];
function portfolio(o: { cash?: number; equity?: number; positions?: SimPosition[]; orders?: Order[]; hf?: number } = {}): PortfolioView {
  return {
    equityUsd: () => o.equity ?? 100_000,
    cashUsd: () => o.cash ?? 100_000,
    positions: () => o.positions ?? [],
    openOrders: () => o.orders ?? [],
    healthFactor: () => o.hf ?? Number.POSITIVE_INFINITY,
  };
}

const perp = (size: number, px = 3000): SimPosition => ({ market: "ETH", venue: "hyperliquid", size, entryPx: px, usd: size * px });
const wallet = (token: string, size: number, px = 3000): SimPosition => ({ market: token, venue: "uniswap-v4", size, entryPx: px, usd: size * px });
const aave = (asset: string, usd: number): SimPosition => ({ market: asset, venue: "aave-v3", size: usd, entryPx: 1, usd });
const cloid = (n: number) => `0x${n.toString(16).padStart(32, "0")}`;

/** Runs one bar and checks every intent against the real gate-1 schema. */
function step<P extends Record<string, number | string | boolean>>(s: Strategy<P>, cs: number[], pf = portfolio(), o: { funding?: number; halfSpreadBps?: number; params?: Partial<P> } = {}): Action[] {
  const { mkt, ev } = market(cs, o);
  const out = s.onEvent(ev, mkt, pf, { ...s.defaults, ...o.params });
  for (const a of out) {
    const r = ActionSchema.safeParse(a);
    assert.ok(r.success, `${JSON.stringify(a)}: ${r.error?.message}`);
  }
  return out;
}

const orders = (xs: Action[]) => xs as (PerpOrderAction & { rationale?: string })[];
const flat = (n: number, px = 3000) => Array.from({ length: n }, () => px);
// Oscillating log price (sd about 0.7%) with a chosen final deviation, for z-score tests.
const wave = (n: number, lastDev: number) => [...Array.from({ length: n - 1 }, (_, i) => 3000 * Math.exp(0.01 * Math.sin((2 * Math.PI * i) / 12))), 3000 * Math.exp(lastDev)];

describe("registry", () => {
  it("exports six strategies with unique ids, sane warmups and mandate-bounded defaults", () => {
    assert.equal(strategies.length, 6);
    assert.equal(new Set(strategies.map((s) => s.id)).size, 6);
    for (const s of strategies) assert.ok(s.warmup >= 1 && s.name && s.description);
    assert.ok((meanReversion.defaults.notionalUsd as number) < mandate.portfolio.auto_approve_below_usd);
    assert.equal(marketMaker.defaults.maxInventoryUsd, mandate.venues.hyperliquid!.max_notional_usd);
    assert.ok(lendingLoop.defaults.deleverageHf > mandate.venues["aave-v3"]!.min_health_factor);
    assert.ok(lendingLoop.defaults.targetHf > lendingLoop.defaults.deleverageHf);
  });
  it("ignores events that are not bars", () => {
    const { mkt } = market(wave(200, -0.025), { funding: 0.001 });
    const ev: SimEvent = { kind: "funding", t: 0, market: "ETH", rateHourly: 0.001 };
    for (const s of strategies) assert.deepEqual(s.onEvent(ev, mkt, portfolio(), s.defaults), [], s.id);
  });
});

describe("mean reversion", () => {
  it("buys post-only at the bid when z is between -entryZ and -stopZ", () => {
    const [a] = orders(step(meanReversion, wave(48, -0.025)));
    assert.equal(a.side, "buy");
    assert.equal(a.orderType, "alo");
    assert.ok(Number(a.price) < 3000 * Math.exp(-0.025));
    assert.equal(a.reduceOnly, undefined);
  });
  it("sells when z is stretched upwards; IOC when maker is off", () => {
    const [a] = orders(step(meanReversion, wave(48, 0.025), portfolio(), { params: { maker: false } }));
    assert.equal(a.side, "sell");
    assert.equal(a.orderType, "ioc");
    assert.equal(a.price, undefined);
  });
  it("does not enter past the stop band", () => {
    assert.deepEqual(step(meanReversion, wave(48, -0.06)), []);
  });
  it("stops a long out with a reduce-only IOC", () => {
    const [a] = orders(step(meanReversion, wave(48, -0.06), portfolio({ positions: [perp(1)] })));
    assert.deepEqual([a.side, a.orderType, a.reduceOnly, Number(a.size)], ["sell", "ioc", true, 1]);
  });
  it("takes profit near the mean and cancels stale orders first", () => {
    const out = step(meanReversion, wave(48, 0), portfolio({ positions: [perp(-1)], orders: [{ cloid: cloid(7), market: "ETH", side: "sell", px: 3010, size: 1 }] }));
    assert.equal(out[0].type, "cancel");
    const exit = out[1] as PerpOrderAction;
    assert.deepEqual([exit.side, exit.reduceOnly], ["buy", true]);
  });
  it("holds a long while z is still stretched", () => {
    assert.deepEqual(step(meanReversion, wave(48, -0.025), portfolio({ positions: [perp(1)] })), []);
  });
});

describe("momentum", () => {
  const up = [...flat(191), 3030];
  it("buys on a fast-over-slow cross", () => {
    const [a] = orders(step(momentum, up));
    assert.deepEqual([a.side, a.orderType, Number(a.size)], ["buy", "ioc", 0.99]);
  });
  it("closes a long and goes short on the opposite cross", () => {
    const out = orders(step(momentum, [...flat(191), 2970], portfolio({ positions: [perp(1)] })));
    assert.deepEqual(out.map((o) => [o.side, o.reduceOnly ?? false]), [["sell", true], ["sell", false]]);
  });
  it("does nothing when already positioned with the trend", () => {
    assert.deepEqual(step(momentum, up, portfolio({ positions: [perp(1)] })), []);
  });
  it("trails a stop atrMult x ATR below the high since the cross", () => {
    const rise = Array.from({ length: 85 }, (_, i) => 3000 * 1.01 ** (i + 1));
    const top = rise[rise.length - 1];
    const cs = [...flat(104), ...rise, top * 0.97, top * 0.97 ** 2, top * 0.97 ** 3];
    const out = orders(step(momentum, cs, portfolio({ positions: [perp(1, top)] })));
    assert.equal(out.length, 1);
    assert.deepEqual([out[0].side, out[0].reduceOnly], ["sell", true]);
    assert.match(out[0].rationale!, /trailing stop/);
  });
});

describe("funding carry", () => {
  it("opens the spot leg alone when funding is rich, then shorts the same notional once spot is held", () => {
    const [s, ...rest] = step(fundingCarry, flat(5), portfolio(), { funding: 0.0001 }) as [SwapAction];
    assert.deepEqual([s.tokenIn, s.tokenOut, s.amountIn, rest.length], ["USDC", "WETH", "3000.00", 0]);
    const [p] = orders(step(fundingCarry, flat(5), portfolio({ positions: [wallet("WETH", 1)] }), { funding: 0.0001 }));
    assert.deepEqual([p.side, p.orderType, Number(p.size), p.reduceOnly], ["sell", "ioc", 1, undefined]);
  });
  it("stays out when funding is below the entry threshold", () => {
    assert.deepEqual(step(fundingCarry, flat(5), portfolio(), { funding: 0.000005 }), []);
  });
  it("unwinds both legs when funding turns negative", () => {
    const [p, s] = step(fundingCarry, flat(5), portfolio({ positions: [perp(-1), wallet("WETH", 1)] }), { funding: -0.00001 }) as [PerpOrderAction, SwapAction];
    assert.deepEqual([p.side, p.reduceOnly, Number(p.size)], ["buy", true, 1]);
    assert.deepEqual([s.tokenIn, s.tokenOut, s.amountIn], ["WETH", "USDC", "1.000000"]);
  });
  it("re-hedges the perp when net delta drifts", () => {
    const [more] = orders(step(fundingCarry, flat(5), portfolio({ positions: [perp(-1), wallet("WETH", 1.2)] }), { funding: 0.0001 }));
    assert.deepEqual([more.side, Number(more.size), more.reduceOnly], ["sell", 0.2, undefined]);
    const [less] = orders(step(fundingCarry, flat(5), portfolio({ positions: [perp(-1), wallet("WETH", 0.9)] }), { funding: 0.0001 }));
    assert.deepEqual([less.side, Number(less.size), less.reduceOnly], ["buy", 0.1, true]);
    assert.deepEqual(step(fundingCarry, flat(5), portfolio({ positions: [perp(-1), wallet("WETH", 1.01)] }), { funding: 0.0001 }), []);
  });
});

describe("Avellaneda-Stoikov", () => {
  const base = { mid: 1, gamma: 5, kappa: 3000, sigma: 0.007, tau: 1, minHalfSpread: 0 };
  it("is symmetric at zero inventory and skews down as inventory grows", () => {
    const q0 = asQuotes({ ...base, q: 0 });
    assert.equal(q0.reservation, 1);
    assert.ok(Math.abs(1 - q0.bid - (q0.ask - 1)) < 1e-15);
    let prev = q0.reservation;
    for (const q of [1, 2, 5, 10]) {
      const r = asQuotes({ ...base, q }).reservation;
      assert.ok(r < prev);
      prev = r;
    }
    assert.ok(asQuotes({ ...base, q: -3 }).reservation > 1);
  });
  it("total spread tends to 2/kappa as gamma -> 0 with no volatility", () => {
    const { halfSpread } = asQuotes({ ...base, sigma: 0, gamma: 1e-9, q: 0 });
    assert.ok(Math.abs(2 * halfSpread - 2 / 3000) < 1e-12);
  });
  it("floors the half-spread at minHalfSpread", () => {
    assert.equal(asQuotes({ ...base, sigma: 0, q: 0, minHalfSpread: 0.01 }).halfSpread, 0.01);
  });

  const cs = wave(49, 0);
  const mid = cs[cs.length - 1];
  it("quotes both sides post-only around mid when flat", () => {
    const [b, a] = orders(step(marketMaker, cs));
    assert.deepEqual([b.side, b.orderType, a.side, a.orderType], ["buy", "alo", "sell", "alo"]);
    assert.ok(Number(b.price) < mid && Number(a.price) > mid);
    assert.ok(Math.abs(mid - Number(b.price) - (Number(a.price) - mid)) <= 0.2, "symmetric within rounding");
    assert.ok(Math.abs(Number(b.size) - 1000 / mid) < 1e-4, "one lot = maxInventoryUsd / maxLots");
  });
  it("skews both quotes down with long inventory and makes the ask reduce-only", () => {
    const [b0, a0] = orders(step(marketMaker, cs));
    const [b, a] = orders(step(marketMaker, cs, portfolio({ positions: [perp(3000 / mid)] })));
    assert.ok(Number(b.price) < Number(b0.price) && Number(a.price) < Number(a0.price));
    assert.equal(a.reduceOnly, true);
  });
  it("stops bidding at the mandate inventory cap", () => {
    const out = orders(step(marketMaker, cs, portfolio({ positions: [perp(9500 / mid)] })));
    assert.deepEqual(out.map((o) => o.side), ["sell"]);
  });
  it("keeps quotes inside the requote band and cancels the ones that moved", () => {
    const [b, a] = orders(step(marketMaker, cs));
    const resting: Order[] = [
      { cloid: cloid(1), market: "ETH", side: "buy", px: Number(b.price), size: Number(b.size) },
      { cloid: cloid(2), market: "ETH", side: "sell", px: Number(a.price) * 1.01, size: Number(a.size) },
    ];
    const out = step(marketMaker, cs, portfolio({ orders: resting }));
    assert.deepEqual(out.map((x) => x.type), ["cancel", "order"]);
    assert.equal((out[0] as { cloid: string }).cloid, cloid(2));
    assert.equal((out[1] as PerpOrderAction).side, "sell");
  });
});

describe("LP range", () => {
  // Same shape sim/venues/amm.ts reports: the range is in the market label.
  const lpPos = (lower: string, upper: string, usd = 3000): SimPosition => ({ market: `LP ${Number(lower)}-${Number(upper)}`, venue: "uniswap-v4", size: 1, entryPx: 3000, usd });
  it("opens a range of ±width around the price", () => {
    const [a] = step(lpRange, flat(3)) as LpAction[];
    assert.equal(a.type, "lp-add");
    assert.deepEqual(a.pair, ["USDC", "WETH"]);
    assert.ok(Math.abs(Number(a.lowerPx) - 3000 / 1.1) < 1e-5 && Math.abs(Number(a.upperPx) - 3300) < 1e-5);
    assert.equal(a.amountUsd, "3000.00");
  });
  it("holds while the price stays near the centre", () => {
    assert.deepEqual(step(lpRange, [3000, 3050], portfolio({ positions: [lpPos("2727.272727", "3300.000000")] })), []);
  });
  it("recentres once the drift passes rebalanceAt of the half-width, removing the exact range it added", () => {
    const [opened] = step(lpRange, flat(3)) as LpAction[];
    const px = 3000 * 1.1 ** 0.9;
    const [rm, add] = step(lpRange, [3000, px], portfolio({ positions: [lpPos(opened.lowerPx, opened.upperPx, 3200.004)] })) as LpAction[];
    assert.deepEqual([rm.type, Number(rm.lowerPx), Number(rm.upperPx), rm.amountUsd], ["lp-remove", Number(opened.lowerPx), Number(opened.upperPx), "3200.01"]);
    assert.equal(add.type, "lp-add");
    assert.ok(Number(add.lowerPx) < px && Number(add.upperPx) > px);
    assert.equal(add.amountUsd, "3000.00", "re-add is capped at amountUsd");
  });
  it("ignores dust and spot holdings on the same venue", () => {
    const [a] = step(lpRange, flat(3), portfolio({ positions: [lpPos("100", "200", 0.5), wallet("WETH", 1)] })) as LpAction[];
    assert.equal(a.type, "lp-add");
  });
});

describe("lending loop", () => {
  it("deploys own capital first: swap a clip to WETH and supply it", () => {
    const [s, l] = step(lendingLoop, flat(2)) as [SwapAction, LendingAction];
    assert.deepEqual([s.tokenIn, s.tokenOut, s.amountIn], ["USDC", "WETH", "3000.00"]);
    assert.deepEqual([l.venue, l.type, l.asset, l.amount], ["aave-v3", "supply", "WETH", "0.990000"]);
  });
  it("enables collateral on the first Aave v4 supply", () => {
    const out = step(lendingLoop, flat(2), portfolio(), { params: { venue: "aave-v4" } }) as LendingAction[];
    assert.deepEqual(out.map((a) => a.type), ["swap", "supply", "collateral"]);
    assert.equal(out[2].enabled, true);
  });
  it("loops once deployed: borrow USDC, swap to WETH, supply", () => {
    const out = step(lendingLoop, flat(2), portfolio({ cash: 20_000, positions: [aave("WETH", 80_000)] })) as LendingAction[];
    assert.deepEqual(out.map((a) => [a.type, a.asset ?? (a as unknown as SwapAction).tokenIn]), [["borrow", "USDC"], ["swap", "USDC"], ["supply", "WETH"]]);
    assert.equal(out[0].amount, "3000.00");
  });
  it("sweeps idle WETH into supply ahead of the bar's step", () => {
    const out = step(lendingLoop, flat(2), portfolio({ cash: 20_000, positions: [aave("WETH", 80_000), wallet("WETH", 0.5)] })) as LendingAction[];
    assert.deepEqual([out[0].type, out[0].asset, out[0].amount], ["supply", "WETH", "0.500000"]);
    assert.deepEqual(out.slice(1).map((a) => a.type), ["borrow", "swap", "supply"]);
    const held = step(lendingLoop, flat(2), portfolio({ cash: 20_000, positions: [aave("WETH", 80_000), aave("USDC", -10_000), wallet("WETH", 0.5)], hf: 1.8 })) as LendingAction[];
    assert.deepEqual(held.map((a) => a.type), ["supply"]);
  });
  it("repays from cash when HF falls below the deleverage level", () => {
    const out = step(lendingLoop, flat(2), portfolio({ cash: 20_000, positions: [aave("WETH", 80_000), aave("USDC", -40_000)], hf: 1.66 })) as LendingAction[];
    assert.deepEqual(out.map((a) => [a.type, a.asset, a.amount]), [["repay", "USDC", "3000.00"]]);
  });
  it("with no cash left, deleverages by withdraw, swap to USDC, repay", () => {
    const out = step(lendingLoop, flat(2), portfolio({ cash: 0, positions: [aave("WETH", 80_000), aave("USDC", -40_000)], hf: 1.66 })) as LendingAction[];
    assert.deepEqual(out.map((a) => a.type), ["withdraw", "swap", "repay"]);
    assert.deepEqual([out[0].asset, out[0].amount, out[2].amount], ["WETH", "1.000000", "2970.00"]);
  });
  it("stops at the borrow cap", () => {
    assert.deepEqual(step(lendingLoop, flat(2), portfolio({ cash: 20_000, positions: [aave("WETH", 100_000), aave("USDC", -20_000)], hf: 4.15 })), []);
  });
  it("never borrows when HF is under target", () => {
    assert.deepEqual(step(lendingLoop, flat(2), portfolio({ cash: 20_000, positions: [aave("WETH", 80_000), aave("USDC", -10_000)], hf: 1.8 })), []);
  });
});
