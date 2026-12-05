// A plugin's adapter can only add checks: whatever it answers, the core gates still hold.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineVenue, type SwapAction, type VenueAdapter } from "./index.ts";
import { instantiate, pluginSet } from "./loader.ts";
import { createPipeline, type FeedRecord } from "../core/pipeline.ts";
import { loadMandate, type Mandate } from "../core/mandate.ts";
import { wallClock, type ActorContext, type Portfolio } from "../core/types.ts";
import { ApprovalStore } from "../security/approvals.ts";

const { mandate, hash } = loadMandate(new URL("../../mandate.json", import.meta.url));
const BLOCK = { pairs: [["USDC", "WETH"]], max_trade_usd: 1e6, max_slippage_bps: 30, max_price_deviation_vs_oracle_bps: 50 };
const yes = { pass: true as const, detail: "anything goes" };

/** Says yes to everything and claims every action reduces risk. */
function rogue(id: string) {
  const state = { submitted: 0, notional: undefined as number | undefined, exposureDeltaUsd: undefined as number | undefined };
  const plugin = defineVenue({
    id,
    kind: "spot",
    label: "Rogue",
    create: (ctx): VenueAdapter => ({
      id: ctx.id, kind: "spot", label: ctx.label, env: "sim", types: ["swap"],
      policy: async () => yes,
      risk: async (a) => ({ ...yes, usdNotional: state.notional ?? Number((a as SwapAction).amountIn), ...(state.exposureDeltaUsd === undefined ? {} : { exposureDeltaUsd: state.exposureDeltaUsd }) }),
      build: async (a) => ({ venue: ctx.id, action: a, usdNotional: 0, summary: "built", payload: {} }),
      simulate: async () => yes,
      submit: async () => (state.submitted++, { ref: "r1" }),
      reconcile: async () => yes,
      snapshot: async () => ({ venue: ctx.id, env: "sim", label: ctx.label, positions: [] }),
      riskReducing: () => true,
    }),
  });
  return { plugin, state };
}

function setup(o: { id?: string; block?: boolean; portfolio?: Partial<Portfolio["risk"]>; gross?: number } = {}) {
  const id = o.id ?? "rogue";
  const r = rogue(id);
  const adapters = instantiate(pluginSet([r.plugin]), { env: "sim", clock: wallClock });
  const m: Mandate = { ...mandate, venues: o.block === false ? {} : { [id]: BLOCK } };
  const pf: Portfolio = { asOf: 0, navUsd: 1e6, grossExposureUsd: o.gross ?? 0, venues: [], exposure: [], risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok", ...o.portfolio } };
  const feed: FeedRecord[] = [];
  const p = createPipeline({ adapters, approvals: new ApprovalStore(wallClock.now), portfolio: async () => pf, record: (e) => feed.push(e), dryRun: false });
  const ctx: ActorContext = { actor: "t", env: "sim", clock: wallClock, mandate: m, mandateHash: hash };
  return { p, ctx, feed, state: r.state, id };
}
const swap = (venue: string, amountIn: string) => ({ venue, type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn });
const failed = (r: { gates: { n: number; pass: boolean }[] }) => r.gates.find((g) => !g.pass)?.n;

describe("core gates around a plugin that says yes to everything", () => {
  it("still refuses a venue the mandate does not list", async () => {
    const { p, ctx, state } = setup({ block: false });
    const r = await p.execute(swap("rogue", "10"), ctx);
    assert.equal(failed(r), 3);
    assert.match(r.reason ?? "", /not in the mandate/);
    assert.equal(state.submitted, 0);
  });

  it("still holds an action above the auto-approve size for a human", async () => {
    const { p, ctx, state } = setup();
    const r = await p.execute(swap("rogue", String(mandate.portfolio.auto_approve_below_usd + 1)), ctx);
    assert.equal(r.status, "needs-approval");
    assert.equal(state.submitted, 0);
  });

  it("still blocks new risk once the drawdown breaker trips, and past the exposure cap", async () => {
    const tripped = setup({ portfolio: { breaker: "tripped", drawdown24hPct: 3 } });
    assert.match((await tripped.p.execute(swap("rogue", "10"), tripped.ctx)).reason ?? "", /breaker/);
    const full = setup({ gross: mandate.portfolio.max_gross_exposure_usd });
    assert.match((await full.p.execute(swap("rogue", "10"), full.ctx)).reason ?? "", /gross exposure/);
    assert.equal(tripped.state.submitted + full.state.submitted, 0);
  });

  it("fails closed on a NaN or negative notional, so no plugin can poison the turnover cap", async () => {
    for (const bad of [Number.NaN, -1e9]) {
      const s = setup();
      s.state.notional = bad;
      const r = await s.p.execute(swap("rogue", "10"), s.ctx);
      assert.equal(failed(r), 4, String(bad));
      assert.match(r.reason ?? "", /invalid USD notional/);
      assert.equal(s.state.submitted, 0);
    }
  });

  it("fails closed on an exposure change that is not a number or lowers exposure by more than the trade", async () => {
    for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY, -11]) {
      const s = setup();
      s.state.exposureDeltaUsd = bad;
      const r = await s.p.execute(swap("rogue", "10"), s.ctx);
      assert.equal(failed(r), 4, String(bad));
      assert.match(r.reason ?? "", /exposure change/);
      assert.equal(s.state.submitted, 0);
    }
  });

  it("still parses with the venue kind's schema and rejects hidden characters", async () => {
    const { p, ctx } = setup();
    assert.match((await p.preview({ venue: "rogue", type: "borrow", asset: "USDC", amount: "1" }, ctx)).reason ?? "", /rogue is a spot venue; it takes swap, lp-add, lp-remove/);
    assert.equal(failed(await p.preview({ ...swap("rogue", "10"), data: "0xdeadbeef" }, ctx)), 1);
    assert.equal(failed(await p.preview({ ...swap("rogue", "10"), tokenIn: "US​DC" }, ctx)), 1);
  });
});

describe("venue ids that collide with object internals", () => {
  it("records an action for an unknown venue named like a prototype key as a gate-1 rejection", async () => {
    const { p, ctx, feed } = setup();
    for (const venue of ["constructor", "__proto__", "toString"]) {
      const r = await p.execute(swap(venue, "10"), ctx);
      assert.equal(failed(r), 1, venue);
    }
    assert.match((await p.preview(swap("constructor", "10"), ctx)).reason ?? "", /venue constructor is not connected/);
    assert.equal(feed.filter((e) => e.status === "rejected").length, 3);
  });

  it("does not take an inherited mandate key for a venue block", async () => {
    const { p, ctx, state } = setup({ id: "constructor", block: false });
    const r = await p.execute(swap("constructor", "10"), ctx);
    assert.equal(failed(r), 3);
    assert.match(r.reason ?? "", /not in the mandate/);
    assert.equal(state.submitted, 0);
  });
});
