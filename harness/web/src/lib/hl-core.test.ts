import { test } from "node:test";
import assert from "node:assert/strict";
import { applyL2Diff, bookFromSnapshot, cumulative, decodeCompressed, marketNetwork, roundPerpPx, roundSize, sameCandle, spread, type Book } from "./hl-core.ts";

const book = (): Book =>
  bookFromSnapshot({
    coin: "ETH",
    time: 1,
    levels: [
      [{ px: "100.0", sz: "1", n: 1 }, { px: "99.5", sz: "2", n: 1 }, { px: "99.0", sz: "3", n: 1 }],
      [{ px: "100.5", sz: "1", n: 1 }, { px: "101.0", sz: "2", n: 1 }],
    ],
  });

test("decodes the docs' compressed fastAssetCtxs example", async () => {
  const d = await decodeCompressed<Record<string, { markPx: string }>>("q1ZyCnFWsqpWyk0syg6oULJSsjQ3NTDQM1Wq1VFyDfFAkTI2MzXQMwJLVVRWWfmFuTiiyBuamOoZKdXWAgA=");
  assert.deepEqual(d, { BTC: { markPx: "97500.5" }, ETH: { markPx: "3650.25" }, "xyz:NVDA": { markPx: "145.2" } });
});

test("removes by previous index before upserting by price", () => {
  // Index 0 on bids is removed even though an upsert for a new best bid arrives in the same diff.
  const b = applyL2Diff(book(), { c: "ETH", t: 2, r: [[0], []], l: [[{ p: "100.2", s: "5" }], [{ p: "101.0", s: "9" }]] });
  assert.deepEqual(b.bids.map((x) => x.px), ["100.2", "99.5", "99.0"]);
  assert.deepEqual(b.asks.map((x) => [x.px, x.sz]), [["100.5", "1"], ["101.0", "9"]]);
  assert.equal(b.time, 2);
  assert.equal(b.asks[1].n, null);
});

test("several removed indexes refer to the previous book, not a shifting one", () => {
  const b = applyL2Diff(book(), { c: "ETH", t: 2, r: [[0, 2], [1]], l: [[], []] });
  assert.deepEqual(b.bids.map((x) => x.px), ["99.5"]);
  assert.deepEqual(b.asks.map((x) => x.px), ["100.5"]);
});

test("keeps sides sorted and does not mutate the input book", () => {
  const before = book();
  const b = applyL2Diff(before, { c: "ETH", t: 3, r: [[], []], l: [[{ p: "99.7", s: "1" }], [{ p: "100.7", s: "1" }]] });
  assert.deepEqual(b.bids.map((x) => x.px), ["100.0", "99.7", "99.5", "99.0"]);
  assert.deepEqual(b.asks.map((x) => x.px), ["100.5", "100.7", "101.0"]);
  assert.equal(before.bids.length, 3);
});

test("a zero-size upsert removes the level", () => {
  const b = applyL2Diff(book(), { c: "ETH", t: 4, r: [[], []], l: [[{ p: "99.5", s: "0" }], []] });
  assert.deepEqual(b.bids.map((x) => x.px), ["100.0", "99.0"]);
});

test("spread and cumulative depth", () => {
  const s = spread(book())!;
  assert.equal(s.abs, 0.5);
  assert.ok(Math.abs(s.bps - (0.5 / 100.25) * 1e4) < 1e-9);
  assert.deepEqual(cumulative(book().bids), [1, 3, 6]);
  assert.equal(spread({ bids: [], asks: [] }), null);
});

test("perp price rounding follows 5 significant figures and 6 - szDecimals decimals", () => {
  assert.equal(roundPerpPx(1641.234, 4), "1641.2"); // 5 sig figs
  assert.equal(roundPerpPx(59212.7, 5), "59213"); // 5 sig figs, no decimals left
  assert.equal(roundPerpPx(0.0123456, 2), "0.0123"); // capped at 6 - 2 = 4 decimals
  assert.equal(roundPerpPx(120000, 5), "120000"); // integers always allowed
  assert.equal(roundSize(0.123456, 4), "0.1234");
  assert.equal(roundSize(0.3, 1), "0.3");
});

test("sameCandle is true only while no new UTC-aligned bar has opened", () => {
  const t = Date.UTC(2026, 10, 29, 10, 0, 1);
  assert.ok(sameCandle(t, t + 58_000, 60_000));
  assert.ok(!sameCandle(t, t + 59_000, 60_000));
  assert.ok(sameCandle(t, Date.UTC(2026, 10, 29, 11, 59), 4 * 3_600_000));
  assert.ok(!sameCandle(t, Date.UTC(2026, 10, 29, 12), 4 * 3_600_000));
});

test("market data follows the venue: paper reads mainnet, live reads its own network", () => {
  assert.equal(marketNetwork("paper", "testnet"), "mainnet");
  assert.equal(marketNetwork("paper", undefined), "mainnet");
  assert.equal(marketNetwork("live", "testnet"), "testnet");
  assert.equal(marketNetwork("live", "mainnet"), "mainnet");
  assert.equal(marketNetwork("live", undefined), "testnet");
  assert.equal(marketNetwork(undefined, "testnet"), "mainnet");
});
