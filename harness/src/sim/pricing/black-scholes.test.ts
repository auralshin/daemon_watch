import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { blackScholes, impliedVol, normCdf, protectiveHedgeCost, type BsInput } from "./black-scholes.ts";

const close = (a: number, b: number, rel = 1e-9, abs = 1e-12) => Math.abs(a - b) <= Math.max(abs, rel * Math.max(Math.abs(a), Math.abs(b)));
const near = (a: number, b: number, rel?: number, abs?: number) => assert.ok(close(a, b, rel, abs), `${a} vs ${b}`);

const grid: BsInput[] = [];
for (const S of [50, 100, 180]) for (const K of [80, 100, 120]) for (const T of [0.02, 0.5, 2]) for (const vol of [0.1, 0.6, 1.5]) for (const r of [0, 0.05]) for (const type of ["call", "put"] as const) grid.push({ S, K, T, vol, r, type });

describe("normCdf", () => {
  it("matches reference values in the body and the tails", () => {
    const ref: [number, number][] = [[0, 0.5], [-1, 0.15865525393145705], [1.96, 0.9750021048517795], [-4, 3.167124183311992e-5], [-5, 2.866515718791939e-7], [-8, 6.22096057427178e-16], [-10, 7.61985302416047e-24]];
    for (const [x, v] of ref) near(normCdf(x), v, 1e-12);
  });
  it("is symmetric and continuous across the series/fraction switch", () => {
    for (const x of [0.3, 2.5, 4.9999, 5, 7]) near(normCdf(x) + normCdf(-x), 1, 1e-14);
    assert.ok(normCdf(-5.0000001) < normCdf(-4.9999999));
  });
});

describe("blackScholes", () => {
  it("prices the textbook reference (S=K=100, T=1, r=5%, vol=20%)", () => {
    near(blackScholes({ S: 100, K: 100, T: 1, vol: 0.2, r: 0.05, type: "call" }).price, 10.450583572185565, 1e-12);
    near(blackScholes({ S: 100, K: 100, T: 1, vol: 0.2, r: 0.05, type: "put" }).price, 5.573526022256971, 1e-12);
  });

  it("satisfies put-call parity", () => {
    for (const g of grid.filter((x) => x.type === "call")) {
      const c = blackScholes(g).price;
      const p = blackScholes({ ...g, type: "put" }).price;
      near(c - p, g.S - g.K * Math.exp(-g.r * g.T), 1e-10, 1e-10);
    }
  });

  it("greeks match central finite differences", () => {
    for (const g of grid) {
      const at = (d: Partial<BsInput>) => blackScholes({ ...g, ...d }).price;
      const x = blackScholes(g);
      // Spot bumps scale with one standard deviation of the price, so short, low-vol options are not over-bumped.
      const sd = g.S * g.vol * Math.sqrt(g.T);
      const hS = 1e-4 * sd;
      const hV = 1e-5;
      const hT = 1e-6 * g.T;
      const hR = 1e-6;
      near(x.delta, (at({ S: g.S + hS }) - at({ S: g.S - hS })) / (2 * hS), 1e-6, 1e-8);
      // Second difference: larger step, looser tolerance (truncation vs cancellation).
      const h2 = 1e-2 * sd;
      near(x.gamma, (at({ S: g.S + h2 }) - 2 * at({}) + at({ S: g.S - h2 })) / (h2 * h2), 1e-4, 1e-6);
      near(x.vega, (at({ vol: g.vol + hV }) - at({ vol: g.vol - hV })) / (2 * hV), 1e-6, 1e-7);
      near(x.theta, -(at({ T: g.T + hT }) - at({ T: g.T - hT })) / (2 * hT) / 365, 1e-5, 1e-8);
      near(x.rho, (at({ r: g.r + hR }) - at({ r: g.r - hR })) / (2 * hR), 1e-6, 1e-7);
    }
  });

  it("returns discounted intrinsic value at expiry or zero vol", () => {
    assert.equal(blackScholes({ S: 110, K: 100, T: 0, vol: 0.3, r: 0.05, type: "call" }).price, 10);
    assert.equal(blackScholes({ S: 90, K: 100, T: 0, vol: 0.3, r: 0.05, type: "call" }).price, 0);
    const z = blackScholes({ S: 90, K: 100, T: 1, vol: 0, r: 0.05, type: "put" });
    near(z.price, 100 * Math.exp(-0.05) - 90, 1e-14);
    assert.equal(z.delta, -1);
    assert.equal(z.gamma, 0);
  });

  it("rejects non-finite or non-positive inputs", () => {
    assert.throws(() => blackScholes({ S: Number.NaN, K: 100, T: 1, vol: 0.2, r: 0, type: "call" }), RangeError);
    assert.throws(() => blackScholes({ S: 100, K: 0, T: 1, vol: 0.2, r: 0, type: "call" }), RangeError);
    assert.throws(() => blackScholes({ S: 100, K: 100, T: Infinity, vol: 0.2, r: 0, type: "call" }), RangeError);
  });
});

describe("impliedVol", () => {
  it("round-trips price -> vol -> price", () => {
    for (const g of grid) {
      const { price, vega } = blackScholes(g);
      const { vol, ...rest } = g;
      if (vega < 1e-6) continue;
      // A few ulps of the price, divided by vega, is the best any solver can pin the vol.
      const tol = 1e-9 * vol + (4e-16 * (g.S + g.K)) / vega;
      const iv = impliedVol(price, rest);
      assert.ok(Math.abs(iv - vol) <= tol, `${JSON.stringify(g)}: ${iv}`);
    }
  });
  it("rejects prices outside the no-arbitrage range", () => {
    const p = { S: 100, K: 100, T: 1, r: 0.05, type: "call" as const };
    assert.throws(() => impliedVol(100.5, p), RangeError);
    assert.throws(() => impliedVol(4, p), RangeError);
    assert.throws(() => impliedVol(48, { ...p, type: "put", K: 50 }), RangeError);
  });
});

describe("protectiveHedgeCost", () => {
  it("costs units x put premium and caps the loss at the strike", () => {
    const h = protectiveHedgeCost(10_000, 2_500, 90, 30, 0.6, 0.04);
    const put = blackScholes({ S: 2_500, K: 2_250, T: 30 / 365, vol: 0.6, r: 0.04, type: "put" });
    near(h.costUsd, 4 * put.price, 1e-12);
    near(h.maxLossUsd, 1_000 + h.costUsd, 1e-12);
    near(h.costPct, (h.costUsd / 10_000) * 100, 1e-12);
  });
  it("is monotone: a higher strike or a longer term costs more", () => {
    const base = protectiveHedgeCost(10_000, 2_500, 90, 30, 0.6, 0.04).costUsd;
    assert.ok(protectiveHedgeCost(10_000, 2_500, 95, 30, 0.6, 0.04).costUsd > base);
    assert.ok(protectiveHedgeCost(10_000, 2_500, 90, 60, 0.6, 0.04).costUsd > base);
  });
});
