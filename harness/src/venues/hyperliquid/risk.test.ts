import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../../core/mandate.ts";
import type { PerpOrderAction } from "../../core/types.ts";
import type { Book, MarketCtx, MarketInfo } from "./info.ts";
import type { PerpPosition } from "./paper.ts";
import { checkLeverage, checkOrder, planOrder, type AccountView, type OrderPlan } from "./risk.ts";

const hl = loadMandate(new URL("../../../mandate.json", import.meta.url)).mandate.venues.hyperliquid!;
const ETH: MarketInfo = { name: "ETH", index: 1, szDecimals: 4, maxLeverage: 25, onlyIsolated: false, delisted: false };
const CTX: MarketCtx = { markPx: 3000, oraclePx: 3000, midPx: 3000, funding: 0.0000125 };
const BOOK: Book = {
  coin: "ETH",
  time: 0,
  bids: [{ px: 2999.9, sz: 5 }, { px: 2999.5, sz: 10 }, { px: 2998, sz: 20 }],
  asks: [{ px: 3000.1, sz: 5 }, { px: 3000.5, sz: 10 }, { px: 3002, sz: 20 }],
};
const pos = (size: number, over: Partial<PerpPosition & { cross: boolean }> = {}) => ({ market: "ETH", size, entryPx: 3000, margin: (Math.abs(size) * 3000) / 3, leverage: 3, maxLeverage: 25, fundingUsd: 0, ...over });
const acct = (over: { position?: ReturnType<typeof pos>; openOrderCount?: number; availableUsd?: number; leverage?: number; pendingBuy?: number } = {}): AccountView => ({
  position: (m) => (m === "ETH" ? over.position : undefined),
  openOrderCount: over.openOrderCount ?? 0,
  pendingSize: (m, side) => (m === "ETH" && side === "buy" ? (over.pendingBuy ?? 0) : 0),
  availableUsd: over.availableUsd ?? 100_000,
  leverage: () => over.leverage ?? 3,
});
const order = (over: Partial<PerpOrderAction> = {}): PerpOrderAction => ({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "1", orderType: "ioc", ...over });
function plan(a: PerpOrderAction, book = BOOK, ctx = CTX, limits = hl): OrderPlan {
  const p = planOrder(a, ETH, ctx, book, limits);
  if ("error" in p) throw new Error(p.error);
  return p;
}
const check = (a: PerpOrderAction, account = acct(), limits = hl, book = BOOK) => checkOrder(plan(a, book, CTX, limits), account, limits);

describe("order planning", () => {
  it("derives the IOC protected limit from mid and the slippage cap, rounded toward safety", () => {
    assert.equal(plan(order()).pxWire, "3009");
    assert.equal(plan(order({ side: "sell" })).pxWire, "2991");
    assert.equal(plan(order({ price: "3000.13" })).pxWire, "3000.1", "a tighter user price wins and rounds down for a buy");
    assert.equal(plan(order({ orderType: "limit", side: "sell", price: "3005.01" })).pxWire, "3005.1", "sells round up");
  });
  it("floors size to the lot and refuses a size that rounds to zero", () => {
    assert.equal(plan(order({ size: "0.123456" })).sizeWire, "0.1234");
    assert.match((planOrder(order({ size: "0.00001" }), ETH, CTX, BOOK, hl) as { error: string }).error, /rounds to zero/);
    assert.match((planOrder(order({ orderType: "limit" }), ETH, CTX, BOOK, hl) as { error: string }).error, /need a price/);
  });
});

describe("order risk", () => {
  it("passes a small IOC and reports its worst-case notional", () => {
    const r = check(order());
    assert.equal(r.pass, true, r.detail);
    assert.equal(r.usdNotional, 3009);
  });
  it("caps leverage at the lower of the mandate and the venue", () => {
    const r = check(order(), acct({ leverage: 5 }));
    assert.equal(r.pass, false);
    assert.match(r.detail, /above the cap 3x/);
  });
  it("enforces the $10 venue minimum", () => {
    assert.match(check(order({ size: "0.003" })).detail, /below the venue minimum/);
  });
  it("caps order notional and suggests the nearest size", () => {
    const r = check(order({ orderType: "limit", price: "2999", size: "3.4" }));
    assert.equal(r.pass, false);
    assert.match(r.detail, /above the cap \$10000/);
    assert.equal(r.pass === false && r.nearest, "size 3.3344");
  });
  it("keeps limit prices inside the oracle band", () => {
    assert.match(check(order({ orderType: "limit", price: "2980" })).detail, /bps from oracle/);
    assert.equal(check(order({ orderType: "limit", price: "2990" })).pass, true);
  });
  it("caps a taking limit at the slippage limit from mid", () => {
    assert.match(check(order({ orderType: "limit", price: "3012" })).detail, /slippage cap 30 bps/);
  });
  it("limits size to a share of visible depth inside the band", () => {
    const thin: Book = { ...BOOK, asks: [{ px: 3000.1, sz: 1 }, { px: 3000.5, sz: 2 }, { px: 3100, sz: 100 }] };
    const r = check(order({ size: "0.5" }), acct(), hl, thin);
    assert.match(r.detail, /over 10% of the 3 ETH visible/);
    assert.equal(check(order({ size: "0.3" }), acct(), hl, thin).pass, true);
  });
  it("counts open orders only for orders that can rest", () => {
    assert.match(check(order({ orderType: "limit", price: "2990" }), acct({ openOrderCount: 10 })).detail, /10 open orders, cap 10/);
    assert.equal(check(order(), acct({ openOrderCount: 10 })).pass, true);
  });
  it("requires the post-fill liquidation distance", () => {
    const r = check(order(), acct(), { ...hl, min_liquidation_distance_pct: 40 });
    assert.match(r.detail, /liquidation would be 3\d\.\d% from mark, minimum 40%/);
  });
  it("says a liquidation it cannot reach is unreachable", () => {
    const r = check(order(), acct({ leverage: 1 }));
    assert.equal(r.pass, true, r.detail);
    assert.match(r.detail, /liquidation unreachable\)$/);
    const book: Book = { coin: "ETH", time: 0, bids: [{ px: 1650, sz: 50 }], asks: [{ px: 1650.3, sz: 50 }] };
    const ctx = { markPx: 1650.15, oraclePx: 1650, midPx: 1650.15, funding: 0 };
    const p = planOrder(order({ size: "0.0121" }), ETH, ctx, book, hl);
    assert.match(checkOrder(p as OrderPlan, acct({ leverage: 1 }), hl).detail, /liquidation unreachable\)$/, "float noise is not 100% away");
  });
  it("requires margin and fees to fit in free collateral", () => {
    assert.match(check(order(), acct({ availableUsd: 100 })).detail, /margin and fees/);
  });
  it("caps the resulting position notional, not just the order", () => {
    assert.match(check(order(), acct({ position: pos(3) })).detail, /position would be \$12000/);
  });
  it("counts resting same-side orders toward the position cap, so small orders cannot stack past it", () => {
    const small = order({ orderType: "alo", price: "2995", size: "1.3" }); // $3,893: under the order cap and auto-approve
    assert.equal(check(small, acct({ pendingBuy: 1.3 })).pass, true);
    assert.match(check(small, acct({ pendingBuy: 2.2 })).detail, /with resting orders, cap/);
  });
  it("caps resting reduce-only orders by the open-order limit too", () => {
    assert.match(check(order({ side: "sell", reduceOnly: true, orderType: "limit", price: "3001" }), acct({ position: pos(1), openOrderCount: 10 })).detail, /open orders/);
  });
  it("refuses a post-only order that would cross", () => {
    assert.match(check(order({ orderType: "alo", price: "3000.1" })).detail, /would cross/);
  });
  it("trades isolated only", () => {
    assert.match(check(order(), acct({ position: pos(1, { cross: true }) })).detail, /cross-margined/);
  });
  it("lets reduce-only orders through the size limits but never lets them add", () => {
    const r = check(order({ side: "sell", size: "1", reduceOnly: true }), acct({ position: pos(1), leverage: 10 }));
    assert.equal(r.pass, true, r.detail);
    assert.match(check(order({ side: "buy", reduceOnly: true }), acct({ position: pos(1) })).detail, /would not reduce/);
    assert.match(check(order({ side: "sell", reduceOnly: true })).detail, /would not reduce/);
    assert.match(check(order({ side: "sell", reduceOnly: true, orderType: "limit", price: "2900" }), acct({ position: pos(1) })).detail, /bps from oracle/, "price protection still applies");
  });
});

describe("leverage risk", () => {
  const lev = (leverage: number) => ({ venue: "hyperliquid" as const, type: "leverage" as const, market: "ETH", leverage });
  it("caps at the mandate", () => {
    assert.equal(checkLeverage(lev(3), ETH, CTX, acct(), hl).pass, true);
    assert.match(checkLeverage(lev(4), ETH, CTX, acct(), hl).detail, /above the ETH cap 3x/);
  });
  it("checks margin and liquidation distance against an open position", () => {
    assert.match(checkLeverage(lev(1), ETH, CTX, acct({ position: pos(3), availableUsd: 1000 }), hl).detail, /more margin/);
    assert.match(checkLeverage(lev(3), ETH, CTX, acct({ position: pos(1) }), { ...hl, min_liquidation_distance_pct: 40 }).detail, /liquidation would be/);
  });
  it("refuses a raise that would release margin a losing position needs", () => {
    const at = (markPx: number) => checkLeverage(lev(3), ETH, { ...CTX, markPx }, acct({ position: pos(2, { margin: 6000, leverage: 1 }) }), hl);
    assert.equal(at(1000).pass, false, "already past liquidation after the raise");
    assert.equal(at(2700).pass, false, "far from liquidation, but under the margin the venue keeps");
    assert.equal(at(3300).pass, true, at(3300).detail);
  });
});
