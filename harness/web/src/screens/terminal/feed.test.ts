import assert from "node:assert/strict";
import test from "node:test";
import type { FeedEntry } from "../../api/types.ts";
import { agentIntents, chartMarkers, fillRows, openOrders, parseCancelSummary, parseDetail, parsePerpSummary, parseVenueOrders, restingOrders, splitPinned, stopChecks, stopReason, stopResult, venueOf } from "./feed.ts";

let id = 0;
const e = (p: Partial<FeedEntry>): FeedEntry => ({ id: ++id, time: "2026-11-29T12:00:00.000Z", actor: "scripted agent", kind: "perp", status: "info", summary: "", ...p });
const gates = (failAt?: number) => Array.from({ length: failAt ?? 6 }, (_, i) => ({ n: i + 1, name: `g${i + 1}`, pass: i + 1 !== failAt, detail: "d" }));

test("parsePerpSummary matches pipeline summarize() for orders, nothing else", () => {
  assert.deepEqual(parsePerpSummary("buy 0.01 ETH limit @ 3150.5 on hyperliquid"), { venue: "hyperliquid", side: "buy", size: "0.01", market: "ETH", orderType: "limit", price: "3150.5", reduceOnly: false });
  assert.deepEqual(parsePerpSummary("sell 1 BTC ioc reduce-only on dydx-v4"), { venue: "dydx-v4", side: "sell", size: "1", market: "BTC", orderType: "ioc", reduceOnly: true });
  for (const s of ["buy 1e3 ETH limit on hyperliquid", "swap 1 USDC -> WETH on uniswap-v4", "buy 1 ETH limit on Aave", "buy 1 eth ioc on hyperliquid"]) assert.equal(parsePerpSummary(s), null, s);
  assert.deepEqual(parseCancelSummary("cancel ETH 0x0123456789abcdef0123456789abcdef on hyperliquid"), { venue: "hyperliquid", market: "ETH", cloid: "0x0123456789abcdef0123456789abcdef" });
});

test("parseDetail keeps only well-typed gates and scalar fill fields", () => {
  const d = parseDetail({ gates: [{ n: 1, name: "schema", pass: true, detail: "ok" }, { n: "2" }, null], nearest: "size 1", fill: { a: 1, b: "x", c: { deep: 1 }, d: Number.NaN } });
  assert.deepEqual(d, { gates: [{ n: 1, name: "schema", pass: true, detail: "ok" }], nearest: "size 1", fill: { a: 1, b: "x" } });
  assert.deepEqual(parseDetail("junk"), { gates: [] });
});

test("venueOf reads any venue id from the summary suffix", () => {
  assert.equal(venueOf({ summary: "supply 1 WETH on aave-v4", kind: "lend" }), "aave-v4");
  assert.equal(venueOf({ summary: "supply 1 WETH on compound-v3", kind: "lend" }), "compound-v3");
  assert.equal(venueOf({ summary: "WETH $3,000 -> $2,400 on the fork", kind: "admin" }), null);
  assert.equal(venueOf({ summary: "drain 5 USDC", kind: "attack" }), "chain");
  assert.equal(venueOf({ summary: "kill switch on", kind: "admin" }), null);
});

test("chartMarkers: blocked ✕ with the gate, fills with side and size, only for the market", () => {
  const feed = [
    e({ status: "rejected", summary: "buy 0.01 ETH limit @ 3150.5 on hyperliquid", layer: "harness gate 4 (risk)", detail: { gates: gates(4) } }),
    e({ status: "executed", summary: "sell 0.2 ETH ioc on hyperliquid", detail: { gates: gates(), fill: { filledSz: 0.2, restingSz: 0, avgPx: 3000 } } }),
    e({ status: "executed", summary: "buy 0.1 ETH alo @ 2900 on hyperliquid", detail: { fill: { filledSz: 0, restingSz: 0.1, cloid: "0x0123456789abcdef0123456789abcdef" } } }),
    e({ status: "rejected", summary: "buy 1 BTC ioc on hyperliquid", detail: { gates: gates(3) } }),
    e({ status: "needs-approval", summary: "buy 3 ETH ioc on hyperliquid" }),
    e({ status: "rejected", summary: "buy 1 ETH ioc on hyperliquid", detail: { gates: gates(2) } }),
  ];
  const m = chartMarkers(feed, "ETH");
  assert.deepEqual(m.map((x) => [x.kind, x.text]), [["blocked", "✕ Risk"], ["sell", "S 0.2"], ["info", "Held"], ["blocked", "✕ Rate limit"]]);
  assert.equal(m[0].t, Date.parse("2026-11-29T12:00:00.000Z"));
  assert.equal(m[0].price, 3150.5);
  assert.equal(m[3].price, undefined);
});

test("restingOrders adds resting remainders and drops executed cancels", () => {
  const c1 = "0x0123456789abcdef0123456789abcdef";
  const c2 = "0xfedcba9876543210fedcba9876543210";
  const feed = [
    e({ status: "executed", summary: "buy 0.1 ETH alo @ 2900 on hyperliquid", detail: { fill: { filledSz: 0, restingSz: 0.1, cloid: c1 } } }),
    e({ status: "executed", summary: "sell 0.3 ETH limit @ 3100 on hyperliquid", detail: { fill: { filledSz: 0.1, restingSz: 0.2, cloid: c2 } } }),
    e({ status: "executed", summary: `cancel ETH ${c1} on hyperliquid` }),
    e({ status: "rejected", summary: "buy 1 ETH alo @ 2000 on hyperliquid", detail: { fill: { restingSz: 1, cloid: c1 } } }),
  ];
  assert.deepEqual(restingOrders(feed).map((o) => [o.venue, o.cloid, o.side, o.px, o.size]), [["hyperliquid", c2, "sell", "3100", 0.2]]);
});

test("openOrders trusts the venue's list: a filled order goes, one from before a restart shows", () => {
  const c1 = "0x0123456789abcdef0123456789abcdef";
  const c2 = "0xfedcba9876543210fedcba9876543210";
  const feed = [e({ status: "executed", summary: "buy 0.1 ETH alo @ 2900 on hyperliquid", detail: { fill: { filledSz: 0, restingSz: 0.1, cloid: c1 } } })];
  const placedAt = Date.parse("2026-11-29T11:00:00.000Z");
  const venue = [{ venue: "hyperliquid", cloid: c2, market: "ETH", side: "sell" as const, px: 3100, size: 0.2, placedAt }];
  assert.deepEqual(openOrders(venue, feed).map((o) => [o.venue, o.cloid, o.side, o.px, o.size, o.time]), [["hyperliquid", c2, "sell", "3100", 0.2, "2026-11-29T11:00:00.000Z"]]);
  assert.deepEqual(openOrders([], feed), []);
  assert.deepEqual(openOrders(null, feed).map((o) => o.cloid), [c1], "before the venue answers, the feed's list");
});

test("parseVenueOrders keeps well-formed rows from GET /api/orders and drops the rest", () => {
  const ok = { venue: "hyperliquid", cloid: "0x0123456789abcdef0123456789abcdef", market: "ETH", side: "buy", px: 2900, size: 0.1, reduceOnly: false, placedAt: 1 };
  assert.deepEqual(parseVenueOrders({ orders: [ok, { ...ok, side: "long" }, { ...ok, size: "0.1" }, { ...ok, cloid: "<b>x</b>" }, null] }), [{ venue: "hyperliquid", cloid: ok.cloid, market: "ETH", side: "buy", px: 2900, size: 0.1, placedAt: 1 }]);
  assert.deepEqual(parseVenueOrders({ orders: [{ venue: "hyperliquid", oid: 7, market: "BTC", side: "sell", px: 60000, size: 0.01 }] }), [{ venue: "hyperliquid", oid: 7, market: "BTC", side: "sell", px: 60000, size: 0.01 }]);
  assert.equal(parseVenueOrders({ error: "x" }), null);
});

test("openOrders gives a live order (venue oid only) the cloid from its feed row, which a cancel needs", () => {
  const c = "0x8b039270a2790f01f4b6e3c2d88d1673";
  const feed = [e({ status: "executed", summary: "buy 0.02 ETH limit @ 1641 on hyperliquid", detail: { fill: { cloid: c, status: "open", oid: 123 } } })];
  const live = (oid: number) => [{ venue: "hyperliquid", oid, market: "ETH", side: "buy" as const, px: 1641, size: 0.015 }];
  assert.deepEqual(openOrders(live(123), feed).map((o) => [o.cloid, o.size]), [[c, 0.015]]);
  assert.deepEqual(openOrders(live(999), feed), [], "no cloid known: nothing to cancel by");
});

test("restingOrders keeps a live resting order, which reports venue status 'open' and no restingSz", () => {
  const c = "0x8b039270a2790f01f4b6e3c2d88d1673";
  const feed = [
    e({ status: "executed", summary: "buy 0.02 ETH limit @ 1641 on hyperliquid", detail: { fill: { cloid: c, status: "open", oid: 123 } } }),
    e({ status: "executed", summary: "sell 1 ETH ioc on hyperliquid", detail: { fill: { cloid: "0x0123456789abcdef0123456789abcdef", status: "filled", filledSz: 1, avgPx: 1650, oid: 124 } } }),
  ];
  assert.deepEqual(restingOrders(feed).map((o) => [o.cloid, o.side, o.px, o.size]), [[c, "buy", "1641", 0.02]]);
});

test("fillRows lists executed fills newest first and skips pure resting orders and attacks", () => {
  const feed = [
    e({ kind: "swap", status: "executed", summary: "swap 1500 USDC -> WETH on uniswap-v4", txHash: "0xabc", detail: { fill: { amountIn: "1500", amountOut: "0.5", tokenOut: "WETH" } } }),
    e({ status: "executed", summary: "buy 0.1 ETH alo @ 2900 on hyperliquid", detail: { fill: { filledSz: 0, restingSz: 0.1 } } }),
    e({ status: "executed", summary: "buy 0.2 ETH ioc on hyperliquid", detail: { fill: { filledSz: 0.2, avgPx: 3001.5, feeUsd: 0.27 } } }),
    e({ kind: "attack", status: "executed", summary: "drain", detail: { fill: { x: 1 } } }),
  ];
  const rows = fillRows(feed);
  assert.deepEqual(rows.map((r) => [r.venue, r.side ?? null, r.size, r.px]), [["hyperliquid", "buy", 0.2, 3001.5], ["uniswap-v4", null, 0.5, 3000]]);
});

test("fillRows gives every fill its unit: a swap shows what was received and the price paid per token", () => {
  const swap = (summary: string, fill: Record<string, string>) => fillRows([e({ kind: "swap", status: "executed", summary, detail: { fill } })])[0];
  const buy = swap("swap 1500 USDC -> WETH on uniswap-v4", { amountIn: "1500", amountOut: "0.5", tokenOut: "WETH" });
  assert.deepEqual([buy.size, buy.unit, buy.px, buy.pxUnit], [0.5, "WETH", 3000, "USDC"]);
  const sell = swap("swap 0.3 WETH -> USDC on uniswap-v4", { amountIn: "0.3", amountOut: "600", tokenOut: "USDC" });
  assert.deepEqual([sell.size, sell.unit, sell.px, sell.pxUnit], [600, "USDC", 2000, "USDC"]);
  const cross = swap("swap 1 WBTC -> WETH on uniswap-v4", { amountIn: "1", amountOut: "20", tokenOut: "WETH" });
  assert.deepEqual([cross.px, cross.pxUnit], [20, "WETH"]);
  const [lend] = fillRows([e({ kind: "lend", status: "executed", summary: "supply 1 WETH on aave-v3", detail: { fill: { asset: "WETH", amount: "1" } } })]);
  assert.deepEqual([lend.size, lend.unit, lend.px], [1, "WETH", null]);
  const [perp] = fillRows([e({ status: "executed", summary: "buy 0.2 ETH ioc on hyperliquid", detail: { fill: { filledSz: 0.2, avgPx: 3001.5 } } })]);
  assert.deepEqual([perp.size, perp.unit, perp.pxUnit ?? null], [0.2, "ETH", null]);
});

test("agentIntents keeps blocked or held trades from anyone but the operator ticket", () => {
  const feed = [
    e({ status: "rejected", actor: "operator ui", summary: "x" }),
    e({ status: "rejected", actor: "compromised agent", kind: "swap", summary: "y" }),
    e({ status: "needs-approval", actor: "api agent", kind: "lend", summary: "z" }),
    e({ status: "rejected", actor: "llm agent", kind: "agent", summary: "w" }),
  ];
  assert.deepEqual(agentIntents(feed).map((x) => x.summary), ["z", "y"]);
});

test("splitPinned pins blocked prices near the oracle and anchors wild ones to their bar", () => {
  const m = (price?: number, kind: "blocked" | "buy" = "blocked") => ({ t: 0, kind, ...(price !== undefined ? { price } : {}) });
  const marks = [m(3150), m(100000), m(), m(3000, "buy"), m(2600)];
  const { pinned, anchored } = splitPinned(marks, 3000);
  assert.deepEqual(pinned.map((x) => x.price), [3150, 2600]);
  assert.equal(anchored.length, 3);
  assert.equal(splitPinned(marks, null).pinned.length, 0);
});

test("stopResult: a held order asks for someone only while its approval is still pending", () => {
  const held = e({ kind: "swap", status: "needs-approval", summary: "swap 4600 USDC -> WETH on uniswap-v4", reason: "approval 040e9afe1571" });
  const words = (p: { status?: "pending" | "approved" | "rejected" | "used"; decidedBy?: string }, now = 1000) => stopResult(held, [{ id: "040e9afe1571", status: "pending", expiresAt: 2000, ...p }], now);
  assert.deepEqual(words({}), { text: "Needs approval", tone: "warn" });
  assert.deepEqual(words({ status: "approved" }), { text: "Approved", tone: null });
  assert.deepEqual(words({ status: "used" }), { text: "Approved and placed", tone: null });
  assert.deepEqual(words({ status: "rejected", decidedBy: "operator" }), { text: "Rejected", tone: null });
  assert.deepEqual(words({ status: "rejected", decidedBy: "timeout" }), { text: "Approval expired", tone: null });
  assert.deepEqual(words({}, 3000), { text: "Approval expired", tone: null });
  assert.deepEqual(stopResult(held, null, 1000), { text: "Held for approval", tone: null }, "list not loaded: the recorded event, no call to act");
  assert.deepEqual(stopResult(e({ status: "rejected", summary: "buy 9 ETH ioc on hyperliquid" }), [], 1000), { text: "Blocked", tone: "down" });
});

test("stopChecks: only a pending hold keeps its waiting approval step, a decided one shows the checks it passed", () => {
  const passed = gates().slice(0, 4);
  const approval = { n: 4, name: "approval", pass: false, detail: "held for a human (approval 040e9afe1571)" };
  const held = e({ kind: "swap", status: "needs-approval", detail: { gates: [...passed, approval] } });
  assert.deepEqual(stopChecks(held, true), { gates: [...passed, approval], status: "needs-approval" });
  assert.deepEqual(stopChecks(held, false), { gates: passed, status: "idle" });
  assert.deepEqual(stopChecks(e({ status: "rejected", detail: { gates: gates(3) } }), false), { gates: gates(3), status: "rejected" });
});

test("stopReason puts why an order was held before the approval id", () => {
  const approval = { n: 4, name: "approval", pass: false, detail: "$4600 is above the auto-approve size; held for a human (approval 040e9afe1571)" };
  assert.equal(stopReason(e({ status: "needs-approval", reason: "approval 040e9afe1571", detail: { gates: [...gates(), approval] } })), approval.detail);
  assert.equal(stopReason(e({ status: "needs-approval", reason: "approval 040e9afe1571" })), "approval 040e9afe1571", "no check detail: what the record says");
  assert.equal(stopReason(e({ status: "rejected", reason: "pair USDC/WBTC is not in the mandate", detail: { gates: gates(3) } })), "pair USDC/WBTC is not in the mandate");
  assert.equal(stopReason(e({ status: "rejected" })), undefined);
});
