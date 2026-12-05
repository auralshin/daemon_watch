// A run can trade a kind on another venue id (a plugin venue): the sim venue, the strategy and the gates all follow it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../core/mandate.ts";
import type { RunConfig } from "./types.ts";
import { runBacktest } from "./engine.ts";
import { loadData } from "./data/load.ts";
import { RunConfigSchema } from "./api.ts";
import { strategies } from "./strategies/index.ts";

const base = loadMandate(new URL("../../mandate.json", import.meta.url));
const momentum = strategies.find((s) => s.id === "momentum")!;
const cfg = (o: Partial<RunConfig> = {}): RunConfig => ({
  seed: "venues-1", strategy: "momentum", initialCashUsd: 100_000, feesBps: { taker: 4.5, maker: 1.5 }, enforceMandate: true,
  data: { source: "synthetic", model: "gbm", market: "ETH", startPx: 3000, bars: 600, intervalMs: 3_600_000, drift: 0, vol: 0.8 },
  ...o,
});
async function run(c: RunConfig, mandate = base) {
  return runBacktest(c, { strategy: momentum, data: await loadData(c.data, c.seed, { now: 0 }), mandate });
}

describe("sim venue ids", () => {
  it("trades the perp leg under the configured id, gated by that venue's mandate block", async () => {
    const withBlock = { ...base, mandate: { ...base.mandate, venues: { ...base.mandate.venues, "dydx-v4": base.mandate.venues.hyperliquid } } };
    const r = await run(cfg({ venues: { perp: "dydx-v4" } }), withBlock);
    const done = r.trades.filter((t) => t.status === "executed");
    assert.ok(done.length > 0, "the strategy trades");
    assert.deepEqual([...new Set(r.trades.map((t) => t.action.venue))], ["dydx-v4"]);

    const noBlock = await run(cfg({ venues: { perp: "dydx-v4" } }));
    assert.equal(noBlock.trades.filter((t) => t.status === "executed").length, 0);
    assert.ok((noBlock.gateRejections["3 policy"] ?? 0) > 0, "not in the mandate");
  });

  it("defaults to the built-in venues, and the run config only names venue ids", async () => {
    const r = await run(cfg());
    assert.deepEqual([...new Set(r.trades.map((t) => t.action.venue))], ["hyperliquid"]);
    assert.equal(RunConfigSchema.safeParse(cfg({ venues: { lending: "compound-v3" } })).success, true);
    assert.equal(RunConfigSchema.safeParse(cfg({ venues: { perp: "Not An Id" } })).success, false);
    assert.equal(RunConfigSchema.safeParse({ ...cfg(), venues: { options: "x1" } }).success, false);
  });
});
