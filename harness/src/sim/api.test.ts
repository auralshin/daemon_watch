import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sim } from "./api.ts";
import type { RunConfig, RunResult } from "./types.ts";

const cfg = (o: Partial<RunConfig> = {}): RunConfig => ({
  seed: "api",
  strategy: sim.strategies()[0].id,
  data: { source: "synthetic", model: "gbm", market: "ETH", startPx: 3000, bars: 200, intervalMs: 3_600_000, drift: 0, vol: 0.6 },
  initialCashUsd: 100_000,
  feesBps: { taker: 4.5, maker: 1.5 },
  enforceMandate: true,
  ...o,
});

describe("sim api", () => {
  it("lists strategies and the eight scenarios", () => {
    assert.ok(sim.strategies().length > 0);
    assert.equal(sim.scenarios().length, 8);
  });

  it("runs every registered strategy with the mandate, and reports the baseline beside it", async () => {
    for (const s of sim.strategies()) {
      const r = await sim.runBacktest(cfg({ strategy: s.id, scenarios: [{ id: "flash-crash", at: 0.5 }] }));
      assert.equal(r.status, "done", `${s.id}: ${r.error}`);
      assert.equal(r.equity.length, 201);
      assert.equal(r.baseline?.length, 201);
      assert.ok(r.baselineMetrics);
      assert.match(r.dataHash, /^[0-9a-f]{64}$/);
      assert.deepEqual(r.scenarioMarkers.map((m) => m.phase), ["start", "end"]);
    }
  });

  it("every scenario x every strategy x ETH and BTC finishes with finite equity", async () => {
    for (const [market, startPx] of [["ETH", 3000], ["BTC", 60_000]] as const) {
      for (const s of sim.strategies()) {
        for (const sc of sim.scenarios()) for (const at of [0, 0.5]) {
          const r = await sim.runBacktest(cfg({ strategy: s.id, data: { ...cfg().data, market, startPx } as RunConfig["data"], scenarios: [{ id: sc.id, at }] }));
          assert.equal(r.status, "done", `${market} ${s.id} ${sc.id} ${at}: ${r.error}`);
          assert.ok([...r.equity, ...r.baseline!].every((p) => Number.isFinite(p.v)), `${market} ${s.id} ${sc.id} ${at}`);
        }
      }
    }
  });

  it("once the breaker refuses a strategy in a bar, nothing risk-increasing executes after it in that bar", async () => {
    // Certainly risk-increasing whatever the book; withdraw depends on debt, so it is left out.
    const increasing = (a: RunResult["trades"][number]["action"]) => (a.type === "order" && !a.reduceOnly) || ["swap", "lp-add", "supply", "borrow", "collateral"].includes(a.type);
    let refusals = 0;
    for (const s of sim.strategies()) {
      for (const seed of ["a", "b"]) {
        const r = await sim.runBacktest(cfg({ seed, strategy: s.id, initialCashUsd: 10_000, data: { ...cfg().data, bars: 600, drift: -8, vol: 0.4 } as RunConfig["data"] }));
        let barT = Number.NaN;
        for (const x of r.trades) {
          if (x.status === "rejected" && /breaker/.test(x.blockedGate?.detail ?? "")) (barT = x.t), refusals++;
          else assert.ok(!(x.t === barT && x.status === "executed" && increasing(x.action)), `${s.id} ${seed} at ${x.t}: ${JSON.stringify(x.action)}`);
        }
      }
    }
    assert.ok(refusals > 0, "the falling market trips the breaker");
  });

  it("returns an error result for untrusted bad input instead of throwing", async () => {
    const bad = [
      { ...cfg(), initialCashUsd: -1 },
      { ...cfg(), strategy: "nope" },
      { ...cfg(), params: { notAParam: 1 } },
      { ...cfg(), data: { ...cfg().data, bars: 10_000_000 } },
      { ...cfg(), extra: "field" },
      { ...cfg(), scenarios: [{ id: "meteor", at: 0.5 }] },
    ] as unknown as RunConfig[];
    for (const b of bad) {
      const r = await sim.runBacktest(b);
      assert.equal(r.status, "error");
      assert.ok(r.error && r.error.length <= 300);
    }
  });

  it("reports progress up to 1", async () => {
    const seen: number[] = [];
    await sim.runBacktest(cfg(), (p) => seen.push(p));
    assert.equal(seen.at(-1), 1);
  });

  it("refuses a malformed paper config before starting anything", () => {
    assert.throws(() => sim.startPaper({ seed: "p", strategy: sim.strategies()[0].id, market: "../x", intervalMs: 3_600_000, initialCashUsd: 1, feesBps: { taker: 0, maker: 0 }, enforceMandate: true }));
  });

  it("gives a sim clock", () => {
    const c = sim.clock(5);
    c.advanceTo(9);
    assert.equal(c.now(), 9);
  });
});
