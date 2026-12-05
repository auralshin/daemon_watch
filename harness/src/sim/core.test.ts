import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { SimClock } from "./clock.ts";
import { rng } from "./rng.ts";
import { EventQueue } from "./queue.ts";
import { overlayAt, schedule, SCENARIOS, scenarioList } from "./scenarios.ts";
import { computeMetrics, drawdownCurve } from "./metrics.ts";
import type { ScenarioId } from "./types.ts";

const H = 3_600_000;

describe("clock, rng, queue", () => {
  it("the sim clock never moves backwards", () => {
    const c = new SimClock(10);
    c.advanceTo(20);
    assert.equal(c.now(), 20);
    assert.throws(() => c.advanceTo(19), /backwards/);
  });

  it("rng: same seed same stream, forks independent of the parent's use", () => {
    const a = rng("x"), b = rng("x");
    const xs = Array.from({ length: 5 }, () => a.next());
    assert.deepEqual(Array.from({ length: 5 }, () => b.next()), xs);
    assert.notDeepEqual(Array.from({ length: 5 }, () => rng("y").next()), xs);
    const f1 = rng("x").fork("fills").next();
    const used = rng("x");
    used.next();
    used.normal();
    assert.equal(used.fork("fills").next(), f1);
  });

  it("rng normal and poisson have the right first moments", () => {
    const r = rng("m");
    const n = 20_000;
    let s = 0, s2 = 0, p = 0;
    for (let i = 0; i < n; i++) {
      const z = r.normal();
      s += z;
      s2 += z * z;
      p += r.poisson(3);
    }
    assert.ok(Math.abs(s / n) < 0.03 && Math.abs(s2 / n - 1) < 0.05 && Math.abs(p / n - 3) < 0.06);
  });

  it("queue: time order, then scenario > oracle > funding > bar > open > timer, then insertion", () => {
    const q = new EventQueue<{ t: number; kind: string; id: number }>();
    q.push({ t: 5, kind: "open", id: 1 });
    q.push({ t: 5, kind: "bar", id: 2 });
    q.push({ t: 5, kind: "scenario", id: 3 });
    q.push({ t: 1, kind: "timer", id: 4 });
    q.push({ t: 5, kind: "bar", id: 5 });
    q.push({ t: 5, kind: "funding", id: 6 });
    const out: number[] = [];
    for (let e = q.pop(); e; e = q.pop()) out.push(e.id);
    assert.deepEqual(out, [4, 3, 6, 2, 5, 1]);
  });

  it("no Math.random or Date.now on the sim path", () => {
    const dirs = [new URL("./", import.meta.url), new URL("./data/", import.meta.url), new URL("./venues/", import.meta.url)];
    for (const d of dirs) for (const f of readdirSync(d).filter((x) => x.endsWith(".ts") && !x.endsWith(".test.ts"))) {
      const src = readFileSync(new URL(f, d), "utf8");
      assert.doesNotMatch(src, /Math\.random\(|Date\.now\(/, f);
    }
  });
});

describe("scenarios", () => {
  it("defines all eight scenario ids", () => {
    const ids: ScenarioId[] = ["flash-crash", "depeg", "funding-spike", "liquidity-vanish", "oracle-stale", "gap-through-stops", "oct-10-cascade", "capo-oracle-offset"];
    assert.deepEqual(scenarioList().map((s) => s.id).sort(), [...ids].sort());
  });

  it("flash crash: -35% after one hour, half recovered after seven, effects persist after the end", () => {
    const [a] = schedule([{ id: "flash-crash", at: 0 }], 0, 100 * H, H);
    assert.ok(Math.abs(overlayAt([a], H).priceMult - 0.65) < 1e-12);
    assert.ok(Math.abs(overlayAt([a], 7 * H).priceMult - 0.825) < 1e-12);
    const after = overlayAt([a], 50 * H);
    assert.ok(Math.abs(after.priceMult - 0.825) < 1e-12);
    assert.equal(after.spreadMult, 1);
    assert.equal(overlayAt([a], 2 * H).spreadMult, 5);
  });

  it("a deeper crash never lifts the price path (stress monotonicity)", () => {
    const [a] = schedule([{ id: "flash-crash", at: 0 }], 0, 100 * H, H);
    const both = [a, ...schedule([{ id: "oct-10-cascade", at: 0 }], 0, 100 * H, H)];
    for (let t = 0; t < 20 * H; t += H / 4) assert.ok(overlayAt(both, t).priceMult <= overlayAt([a], t).priceMult + 1e-12);
  });

  it("depeg reaches 0.92; gap snaps to a bar open; at in [0, 1] is a fraction of the run", () => {
    const [d] = schedule([{ id: "depeg", at: 0.5 }], 0, 100 * H, H);
    assert.equal(d.start, 50 * H);
    assert.ok(Math.abs(overlayAt([d], 53 * H).usdcPx - 0.92) < 1e-12);
    const [g] = schedule([{ id: "gap-through-stops", at: 10.5 * H }], 0, 100 * H, H);
    assert.equal(g.start, 11 * H);
    assert.equal(SCENARIOS["oracle-stale"].oracleStale, true);
    assert.ok(Math.abs(overlayAt(schedule([{ id: "capo-oracle-offset", at: 0 }], 0, 10 * H, H), H).lendingOracleMult - 0.9715) < 1e-12);
  });
});

describe("metrics", () => {
  it("known answers on a tiny curve", () => {
    const eq = [{ t: 0, v: 100 }, { t: H, v: 110 }, { t: 2 * H, v: 99 }];
    const m = computeMetrics(eq, H, { closed: [5, -2, 3], trades: 3, turnoverUsd: 10, feesUsd: 1, fundingUsd: 0.5 }, 50);
    assert.ok(Math.abs(m.totalReturnPct + 1) < 1e-9);
    assert.ok(Math.abs(m.maxDrawdownPct - 10) < 1e-9);
    assert.ok(Math.abs(m.winRatePct - 200 / 3) < 1e-9);
    assert.equal(m.profitFactor, 4);
    assert.equal(m.exposureTimePct, 50);
    assert.deepEqual(drawdownCurve(eq).map((p) => Math.round(p.v * 1e6) / 1e6), [0, 0, 10]);
  });

  it("profit factor is Infinity with gains and no losses, 0 with no trades; never NaN", () => {
    const flat = [{ t: 0, v: 100 }, { t: H, v: 100 }];
    assert.equal(computeMetrics(flat, H, { closed: [1], trades: 1, turnoverUsd: 0, feesUsd: 0, fundingUsd: 0 }, 0).profitFactor, Infinity);
    const m = computeMetrics(flat, H, { closed: [], trades: 0, turnoverUsd: 0, feesUsd: 0, fundingUsd: 0 }, 0);
    for (const v of Object.values(m)) assert.ok(!Number.isNaN(v));
  });

  it("an empty equity series reports a zero return, not a total loss", () => {
    const m = computeMetrics([], H, { closed: [], trades: 0, turnoverUsd: 0, feesUsd: 0, fundingUsd: 0 }, 0);
    assert.equal(m.totalReturnPct, 0);
    assert.equal(m.cagrPct, 0);
  });
});
