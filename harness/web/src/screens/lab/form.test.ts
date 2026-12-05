import { test } from "node:test";
import assert from "node:assert/strict";
import type { Action } from "../../api/types.ts";
import {
  DEFAULT_BS,
  DEFAULT_COSTS,
  DEFAULT_DATA,
  appendPoint,
  checkLabel,
  drawdownFromEquity,
  draftFromDefaults,
  fillState,
  gateBars,
  hedgeCost,
  orderRows,
  orderWords,
  parseBs,
  parseData,
  parseNumber,
  parsePaper,
  parseParams,
  parseRun,
  spreadScenarios,
  type LabDraft,
} from "./form.ts";

const NOW = Date.UTC(2026, 10, 29, 13, 37, 12);
const defaults = { lookback: 48, entryZ: 2, maker: true, label: "x" };
const draft = (over: Partial<LabDraft> = {}): LabDraft => ({ strategy: "mean-reversion", defaults, params: draftFromDefaults(defaults), costs: DEFAULT_COSTS, enforceMandate: true, ...over });

test("parseNumber rejects empty, hex and junk instead of coercing to 0", () => {
  assert.equal(parseNumber(""), undefined);
  assert.equal(parseNumber("   "), undefined);
  assert.equal(parseNumber("0x10"), undefined);
  assert.equal(parseNumber("12abc"), undefined);
  assert.equal(parseNumber("Infinity"), undefined);
  assert.equal(parseNumber("1e999"), undefined);
  assert.equal(parseNumber(" 2.5 "), 2.5);
  assert.equal(parseNumber("-.5"), -0.5);
  assert.equal(parseNumber("1e3"), 1000);
});

test("params keep the type of their default; a blank number is an error, not 0", () => {
  const ok = parseParams(defaults, { ...draftFromDefaults(defaults), entryZ: "2.25", maker: false });
  assert.deepEqual(ok, { ok: true, value: { lookback: 48, entryZ: 2.25, maker: false, label: "x" } });
  const bad = parseParams(defaults, { ...draftFromDefaults(defaults), lookback: "" });
  assert.equal(bad.ok, false);
  assert.ok(!bad.ok && bad.errors.lookback);
});

test("hyperliquid range snaps to the interval and respects the 5000-candle window", () => {
  const r = parseData({ ...DEFAULT_DATA, market: " eth ", interval: "1h", days: "30" }, NOW);
  assert.ok(r.ok);
  if (r.ok && r.value.source === "hyperliquid") {
    assert.equal(r.value.market, "ETH");
    assert.equal(r.value.end % 3_600_000, 0);
    assert.ok(r.value.end <= NOW);
    assert.equal(r.value.end - r.value.start, 30 * 86_400_000);
  }
  const tooLong = parseData({ ...DEFAULT_DATA, interval: "1h", days: "300" }, NOW);
  assert.ok(!tooLong.ok && /5000/.test(tooLong.errors.days));
  assert.ok(parseData({ ...DEFAULT_DATA, interval: "1d", days: "300" }, NOW).ok);
  assert.ok(!parseData({ ...DEFAULT_DATA, market: "ETH-PERP" }, NOW).ok);
});

test("synthetic spec converts percent inputs to the engine's annual decimals", () => {
  const r = parseData({ ...DEFAULT_DATA, source: "synthetic", model: "gbm", driftPct: "10", volPct: "80", intervalMin: "15", bars: "500" }, NOW);
  assert.deepEqual(r, { ok: true, value: { source: "synthetic", model: "gbm", market: "ETH", startPx: 3000, bars: 500, intervalMs: 900_000, drift: 0.1, vol: 0.8 } });
  assert.ok(!parseData({ ...DEFAULT_DATA, source: "synthetic", bars: "5" }, NOW).ok);
  assert.ok(!parseData({ ...DEFAULT_DATA, source: "synthetic", volPct: "900" }, NOW).ok);
});

test("scenarios spread strictly inside (0, 1), in pick order, capped at 10", () => {
  assert.deepEqual(spreadScenarios(["flash-crash"]), [{ id: "flash-crash", at: 0.5 }]);
  const three = spreadScenarios(["depeg", "funding-spike", "oracle-stale"]).map((s) => s.at);
  assert.deepEqual(three, [0.25, 0.5, 0.75]);
  assert.equal(spreadScenarios(Array(12).fill("depeg")).length, 10);
});

test("parseRun builds the strict body: no frictions, no empty scenarios", () => {
  const r = parseRun(draft(), DEFAULT_DATA, [], NOW);
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(Object.keys(r.value).sort(), ["data", "enforceMandate", "feesBps", "initialCashUsd", "params", "seed", "strategy"]);
    assert.deepEqual(r.value.feesBps, { taker: 4.5, maker: 1.5 });
  }
  const s = parseRun(draft(), DEFAULT_DATA, ["flash-crash"], NOW);
  assert.ok(s.ok && s.value.scenarios?.length === 1);
  const bad = parseRun(draft({ costs: { ...DEFAULT_COSTS, cash: "" }, params: { ...draftFromDefaults(defaults), entryZ: "?" } }), DEFAULT_DATA, [], NOW);
  assert.ok(!bad.ok && bad.errors.cash && bad.errors["param.entryZ"]);
});

test("parsePaper carries market and interval and never a data spec", () => {
  const r = parsePaper(draft({ enforceMandate: false }), "btc", "1m");
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.market, "BTC");
    assert.equal(r.value.intervalMs, 60_000);
    assert.equal(r.value.enforceMandate, false);
    assert.equal("data" in r.value, false);
  }
});

test("a resting maker order and its later venue fill are one row: placed, then filled", () => {
  const alo = { venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "1.2502", orderType: "alo", price: "2399.2" } as Action;
  const ioc = { ...alo, orderType: "ioc", price: undefined } as Action;
  const rows = orderRows([
    { t: 1, action: alo, status: "executed", px: 2399.2, size: 1.2502 },
    { t: 2, action: { ...alo }, status: "executed", px: 2399.2, size: 1.2502, usd: 2999.48 },
    { t: 3, action: ioc, status: "executed", px: 2401, size: 1.2502, usd: 3001.7 },
    { t: 4, action: alo, status: "rejected" },
  ]);
  assert.deepEqual(rows.map((r) => [r.t, r.filledAt, r.usd]), [[1, 2, 2999.48], [3, 3, 3001.7], [4, undefined, undefined]]);
  assert.deepEqual(rows.map(fillState), ["filled", "filled", undefined]);
  // A blocked order still shows what was asked for.
  assert.deepEqual([rows[2].px, rows[2].size], [2399.2, 1.2502]);
});

test("partial fills add up on their order at the average price; an order that never fills stays one row", () => {
  const alo = { venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "1.2201", orderType: "alo", price: "2458.4" } as Action;
  const other = { ...alo, price: "2400" } as Action;
  const rows = orderRows([
    { t: 1, action: alo, status: "executed", px: 2458.4, size: 1.2201 },
    { t: 1, action: other, status: "executed", px: 2400, size: 1.2201 },
    { t: 2, action: { ...alo }, status: "executed", px: 2458.4, size: 0.6, usd: 1475.04 },
  ]);
  assert.deepEqual(rows.map(fillState), ["partly", "none"]);
  const [done] = orderRows([
    { t: 1, action: alo, status: "executed", px: 2458.4, size: 1.2201 },
    { t: 2, action: { ...alo }, status: "executed", px: 2458.4, size: 0.6, usd: 1475.04 },
    { t: 3, action: { ...alo }, status: "executed", px: 2458.4, size: 0.6201, usd: 1524.45 },
  ]);
  assert.equal(fillState(done), "filled");
  assert.equal(done.filledAt, 3);
  assert.ok(Math.abs(done.size! - 1.2201) < 1e-9 && Math.abs(done.usd! - 2999.49) < 1e-9 && Math.abs(done.px! - 2458.4) < 0.01);
});

test("the same order sent twice fills the older one first; a fill whose order was cut from the list is its own row", () => {
  const alo = { venue: "hyperliquid", type: "order", market: "ETH", side: "sell", size: "1", orderType: "alo", price: "2500" } as Action;
  const rows = orderRows([
    { t: 0, action: { ...alo, price: "2600" } as Action, status: "executed", px: 2600, size: 1, usd: 2600 },
    { t: 1, action: alo, status: "executed", px: 2500, size: 1 },
    { t: 2, action: alo, status: "executed", px: 2500, size: 1 },
    { t: 3, action: alo, status: "executed", px: 2500, size: 1, usd: 2500 },
  ]);
  assert.deepEqual(rows.map((r) => [r.t, r.filledAt]), [[0, 0], [1, 3], [2, undefined]]);
});

test("only a perp order can rest: swaps, lending and cancels are done when they execute", () => {
  const swap = { venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "3000.00" } as Action;
  const cancel = { venue: "hyperliquid", type: "cancel", market: "ETH", cloid: "0x00000000000000000000000000000017" } as Action;
  const rows = orderRows([
    { t: 1, action: swap, status: "executed", px: 2251.3, size: 1.33, usd: 3000 },
    { t: 2, action: swap, status: "executed", px: 2251.3, size: 1.33, usd: 3000 },
    { t: 3, action: cancel, status: "executed" },
    { t: 4, action: cancel, status: "executed" },
  ]);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(fillState), [undefined, undefined, undefined, undefined]);
});

test("gateBars parses engine keys and drops junk", () => {
  assert.deepEqual(gateBars({ "4 risk": 3, "3 policy": 5, "4 approval": 1, junk: 9, "2 rate limit": 0 }), [
    { n: 3, name: "policy", count: 5 },
    { n: 4, name: "risk", count: 3 },
    { n: 4, name: "approval", count: 1 },
  ]);
  assert.deepEqual(gateBars(undefined), []);
  assert.deepEqual(gateBars({ "4 ": 1 }), [{ n: 4, name: "risk", count: 1 }]);
});

test("an order reads as its side and type in words; price and size are left to their columns", () => {
  assert.deepEqual(orderWords({ venue: "hyperliquid", type: "order", market: "ETH", side: "sell", size: "0.5", orderType: "alo", price: "3100" }), { side: "Sell", words: "post-only" });
  assert.deepEqual(orderWords({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.5", orderType: "ioc", reduceOnly: true }), { side: "Buy", words: "market, reduce-only" });
  assert.deepEqual(orderWords({ venue: "aave-v3", type: "borrow", asset: "USDC", amount: "1000" }, () => "Aave v3"), { words: "Borrow 1,000 USDC · Aave v3" });
  assert.deepEqual(orderWords({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "3000.00" }), { words: "Swap 3,000.00 USDC → WETH" });
  assert.deepEqual(orderWords({ venue: "hyperliquid", type: "cancel", market: "ETH", cloid: "0x00000000000000000000000000000017" }), { words: "Cancel ETH order 0x0000…0017" });
});

test("Black-Scholes inputs: blanks fall back to the live mid, units become decimals and years", () => {
  const r = parseBs(DEFAULT_BS, 3000);
  assert.deepEqual(r, { ok: true, value: { S: 3000, K: 3000, T: 30 / 365, vol: 0.6, r: 0.04, type: "put" } });
  const waiting = parseBs(DEFAULT_BS, null);
  assert.ok(!waiting.ok && waiting.errors.spot);
  assert.ok(!parseBs({ ...DEFAULT_BS, volPct: "0" }, 3000).ok);
});

test("hedge cost: put premium per unit times units, max loss to the strike plus premium", () => {
  const h = hedgeCost(30_000, 3000, 2700, { price: 50, delta: -0.25 });
  assert.ok(h);
  assert.equal(h.units, 10);
  assert.equal(h.costUsd, 500);
  assert.ok(Math.abs(h.costPct - 500 / 30_000 * 100) < 1e-12);
  assert.equal(h.maxLossUsd, 3000 + 500);
  assert.equal(h.hedgeDelta, -2.5);
  assert.equal(hedgeCost(-5000, 3000, 2700, { price: 50, delta: -0.25 }), null);
  assert.equal(hedgeCost(null, 3000, 2700, { price: 50, delta: -0.25 }), null);
});

test("appendPoint keeps identity when nothing changes", () => {
  const a = [{ t: 1, v: 10 }];
  assert.equal(appendPoint(a, { t: 0, v: 9 }), a);
  assert.equal(appendPoint(a, { t: 1, v: 10 }), a);
  assert.equal(appendPoint(a, { t: 2, v: Number.NaN }), a);
  assert.deepEqual(appendPoint(a, { t: 1, v: 11 }), [{ t: 1, v: 11 }]);
  assert.deepEqual(appendPoint(a, { t: 2, v: 12 }), [{ t: 1, v: 10 }, { t: 2, v: 12 }]);
});

test("drawdownFromEquity is zero at new highs and negative percent below the peak", () => {
  const dd = drawdownFromEquity([{ t: 1, v: 100 }, { t: 2, v: 80 }, { t: 3, v: 120 }, { t: 4, v: 90 }]);
  const want = [0, -20, 0, -25];
  dd.forEach((p, i) => assert.ok(Math.abs(p.v - want[i]) < 1e-9, `${p.v} vs ${want[i]}`));
  assert.deepEqual(drawdownFromEquity([]), []);
});

test("a blocked order names its check; a second reason at the same check stays distinct", () => {
  assert.equal(checkLabel(4, "risk"), "Risk");
  assert.equal(checkLabel(2, "rate limit"), "Rate limit");
  assert.equal(checkLabel(4, "approval"), "Risk (approval)");
});
