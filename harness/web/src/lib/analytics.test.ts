import assert from "node:assert/strict";
import test from "node:test";
import { driftByVenue, driftTone, rejectionMatrix } from "./analytics.ts";

test("rejections pivot into venues by gate, busiest venue first, gates in pipeline order", () => {
  const m = rejectionMatrix({
    rejections: [
      { venue: "uniswap-v4", gate: 4, name: "risk", count: 2 },
      { venue: "hyperliquid", gate: 3, name: "policy", count: 5 },
      { venue: "hyperliquid", gate: 1, name: "schema", count: 1 },
      { venue: "uniswap-v4", gate: 4, name: "risk", count: 1 },
    ],
  });
  assert.deepEqual(m.gates, [{ n: 1, name: "schema" }, { n: 3, name: "policy" }, { n: 4, name: "risk" }]);
  assert.deepEqual(m.rows.map((r) => [r.venue, r.total]), [["hyperliquid", 6], ["uniswap-v4", 3]]);
  assert.deepEqual(m.rows[1].counts, { 4: 3 });
  assert.deepEqual(m.byGate, { 1: 1, 3: 5, 4: 3 });
  assert.equal(m.total, 9);
  assert.equal(m.max, 5);
});

test("an empty report is an empty matrix", () => {
  assert.deepEqual(rejectionMatrix({ rejections: [] }), { gates: [], rows: [], byGate: {}, total: 0, max: 0 });
});

test("drift per venue averages fills and keeps the worst", () => {
  const rows = driftByVenue({
    fills: [
      { venue: "uniswap-v4", at: 1, summary: "", simulated: 100, reconciled: 99.8, driftBps: -20 },
      { venue: "uniswap-v4", at: 3, summary: "", simulated: 100, reconciled: 100.1, driftBps: 10 },
      { venue: "hyperliquid", at: 2, summary: "", simulated: 1650, reconciled: 1650.3, driftBps: -1.8 },
    ],
  });
  assert.deepEqual(rows, [
    { venue: "uniswap-v4", fills: 2, meanBps: -5, worstBps: -20, lastAt: 3 },
    { venue: "hyperliquid", fills: 1, meanBps: -1.8, worstBps: -1.8, lastAt: 2 },
  ]);
});

test("drift tone: past the slippage cap is down, adverse is warn, favourable guard", () => {
  assert.equal(driftTone(-60, 50), "down");
  assert.equal(driftTone(-10, 50), "warn");
  assert.equal(driftTone(-60), "warn");
  assert.equal(driftTone(4, 50), "guard");
});
