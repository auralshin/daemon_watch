import assert from "node:assert/strict";
import test from "node:test";
import { bollinger, ema, rsi, sma, vwap } from "./indicators.ts";

const close = (a: number | null, b: number, eps = 1e-9) => assert.ok(a !== null && Math.abs(a - b) <= eps, `${a} vs ${b}`);

test("sma and ema are null until the window fills, then track a constant exactly", () => {
  assert.deepEqual(sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  const e = ema([5, 5, 5, 5, 5], 3);
  assert.deepEqual(e.slice(0, 2), [null, null]);
  for (const v of e.slice(2)) close(v, 5);
  assert.deepEqual(ema([1, 2], 3), [null, null]);
});

test("ema follows the standard recursion from an SMA seed", () => {
  const e = ema([2, 4, 6, 8], 3);
  close(e[2], 4);
  close(e[3], 8 * 0.5 + 4 * 0.5);
});

test("bollinger bands collapse on a flat series and widen symmetrically otherwise", () => {
  const flat = bollinger(Array(25).fill(10), 20, 2);
  close(flat.upper[24], 10);
  close(flat.lower[24], 10);
  const b = bollinger([1, 3, 1, 3], 4, 2);
  close(b.mid[3], 2);
  close(b.upper[3], 4);
  close(b.lower[3], 0);
});

test("rsi is 100 for steady gains, 0 for steady losses, 50 when flat", () => {
  const up = Array.from({ length: 20 }, (_, i) => i);
  assert.equal(rsi(up, 14)[19], 100);
  assert.equal(rsi([...up].reverse(), 14)[19], 0);
  assert.equal(rsi(Array(20).fill(7), 14)[19], 50);
  assert.equal(rsi(up, 14)[13], null);
});

test("vwap weights typical price by volume and re-anchors at the UTC day", () => {
  const day = 86_400_000;
  const v = vwap([
    { t: day - 120_000, h: 12, l: 8, c: 10, v: 1 },
    { t: day - 60_000, h: 22, l: 18, c: 20, v: 3 },
    { t: day, h: 6, l: 4, c: 5, v: 2 },
    { t: day + 60_000, h: 1, l: 1, c: 1, v: 0 },
  ]);
  close(v[0], 10);
  close(v[1], (10 + 60) / 4);
  close(v[2], 5);
  close(v[3], 5);
});
