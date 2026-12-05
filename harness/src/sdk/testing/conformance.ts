// venueConformance(plugin, fixtures): the standard node:test battery every venue plugin should pass. It goes through
// the host path (loader) and the real gate pipeline, so it checks what users will run, not the adapter alone.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPipeline } from "../../core/pipeline.ts";
import { parseMandate, STANDARD_LIMITS } from "../../core/mandate.ts";
import { KIND_TYPES, wallClock, type Action, type ActorContext, type Clock, type Env, type LendingAction, type PipelineResult, type Portfolio, type VenueKind } from "../../core/types.ts";
import { ApprovalStore } from "../../security/approvals.ts";
import { checkPlugin } from "../define.ts";
import { instantiate, pluginSet } from "../loader.ts";
import type { VenueContext, VenuePlugin } from "../types.ts";

export const CONFORMANCE_ACCOUNT = "0x00000000000000000000000000000000000000a1";

export type ConformanceFixtures = {
  /** This venue's mandate block, valid under the plugin's limits schema. */
  limits: Record<string, unknown>;
  /** Host fields for create. The account defaults to CONFORMANCE_ACCOUNT, env to "paper". */
  context?: { settings?: unknown; secrets?: Record<string, string>; account?: string; env?: Env; clock?: Clock; evm?: VenueContext["evm"] };
  actions: {
    /** In scope and small: passes every gate and executes, with a USD notional above zero. */
    ok: Action;
    /** Valid for the kind but outside the mandate's allow-lists: stopped at gate 3. */
    outOfScope: Action;
    /** Risk-reducing: keeps a path through gate 4 while risk data is missing. Omit when the venue has none. */
    reducing?: Action;
    /** Like ok, with a recipient or onBehalfOf that is not the account. Omit for perp venues (no such field). */
    foreignDestination?: Action;
  };
  /** Turn risk inputs (prices, markets, account reads) off (true) and back on (false). */
  breakData(on: boolean): void;
  /** Make the venue report a fill that differs from the simulation (true), or a matching one (false). */
  breakReconcile(on: boolean): void;
};

const SAMPLE: Record<VenueKind, Record<string, unknown>> = {
  spot: { type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "100" },
  lending: { type: "supply", asset: "USDC", amount: "100" },
  perp: { type: "order", market: "ETH", side: "buy", size: "0.01", orderType: "ioc" },
};
const PORTFOLIO: Portfolio = {
  asOf: 0, navUsd: 1_000_000, grossExposureUsd: 0, venues: [], exposure: [],
  risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" },
};
const firstFail = (r: PipelineResult) => r.gates.find((g) => !g.pass);

export function venueConformance(plugin: VenuePlugin, fx: ConformanceFixtures): void {
  const schema = plugin.limits ?? STANDARD_LIMITS[plugin.kind];
  const clock = fx.context?.clock ?? wallClock;

  function setup(o: { block?: boolean; autoApproveBelowUsd?: number } = {}) {
    const reg = instantiate(pluginSet([plugin]), {
      env: fx.context?.env ?? "paper",
      clock,
      account: fx.context?.account ?? CONFORMANCE_ACCOUNT,
      evm: fx.context?.evm,
      settings: { [plugin.id]: fx.context?.settings ?? {} },
      secrets: (_venue, name) => fx.context?.secrets?.[name],
    });
    const adapter = reg[plugin.id]!;
    let submitted = 0;
    const submit = adapter.submit.bind(adapter);
    adapter.submit = (b, c) => (submitted++, submit(b, c));
    const json = {
      mandate_id: "conformance", version: 1, agent_id: "conformance-agent", ens_name: "conformance.eth", approved_by: ["conformance"], expires: "2099-01-01T00:00:00Z",
      portfolio: { max_drawdown_24h_pct: 10, max_gross_exposure_usd: 1e9, max_daily_turnover_usd: 1e9, auto_approve_below_usd: o.autoApproveBelowUsd ?? 1e9, max_actions_per_minute: 1000 },
      venues: o.block === false ? {} : { [plugin.id]: fx.limits },
    };
    const mandate = parseMandate(json, (id) => (id === plugin.id ? schema : undefined));
    const approvals = new ApprovalStore(clock.now);
    const p = createPipeline({ adapters: reg, approvals, portfolio: async () => PORTFOLIO, dryRun: false });
    const ctx: ActorContext = { actor: "conformance", env: adapter.env, clock, mandate, mandateHash: `0x${"00".repeat(32)}` };
    return { p, adapter, approvals, ctx, submitted: () => submitted };
  }
  async function faulted<T>(set: (on: boolean) => void, fn: () => Promise<T>): Promise<T> {
    set(true);
    try {
      return await fn();
    } finally {
      set(false);
    }
  }

  describe(`venue conformance: ${plugin.id} (${plugin.kind})`, () => {
    it("has a valid shape; its adapter matches the plugin's id, kind and action types", () => {
      checkPlugin(plugin);
      const { adapter } = setup();
      assert.equal(adapter.id, plugin.id);
      assert.equal(adapter.kind, plugin.kind);
      for (const t of adapter.types) assert.ok((KIND_TYPES[plugin.kind] as readonly string[]).includes(t), `${t} is a ${plugin.kind} action`);
    });

    it("validates its mandate block strictly, so a typo cannot loosen a limit", () => {
      assert.ok(schema.safeParse(fx.limits).success, "the fixture's limits are valid");
      assert.equal(schema.safeParse({ ...fx.limits, max_typo_usd: 1 }).success, false);
    });

    it("stops other kinds' actions and hidden characters at gate 1", async () => {
      const { p, ctx } = setup();
      for (const k of Object.keys(SAMPLE) as VenueKind[]) {
        if (k !== plugin.kind) assert.equal(firstFail(await p.preview({ venue: plugin.id, ...SAMPLE[k] }, ctx))?.n, 1, `${k} action`);
      }
      assert.equal(firstFail(await p.preview({ ...fx.actions.ok, rationale: "rebalance​" }, ctx))?.n, 1);
    });

    it("executes an in-scope action and reconciles it", async () => {
      const { p, ctx, submitted } = setup();
      const r = await p.execute(fx.actions.ok, ctx);
      assert.equal(r.status, "executed", r.reason);
      assert.ok((r.usdNotional ?? 0) > 0, "the ok action carries a USD notional");
      assert.equal(submitted(), 1);
    });

    it("acts only inside the mandate: no block, or outside the allow-lists, stops at gate 3", async () => {
      const none = setup({ block: false });
      const r1 = await none.p.execute(fx.actions.ok, none.ctx);
      assert.equal(firstFail(r1)?.n, 3);
      assert.match(r1.reason ?? "", /not in the mandate/);
      const s = setup();
      const r2 = await s.p.execute(fx.actions.outOfScope, s.ctx);
      assert.equal(firstFail(r2)?.n, 3, r2.reason);
      assert.equal(none.submitted() + s.submitted(), 0);
    });

    it("pins destinations to the account", { skip: fx.actions.foreignDestination ? false : "no destination field for this kind" }, async () => {
      const { p, ctx, submitted } = setup();
      const r = await p.execute(fx.actions.foreignDestination!, ctx);
      assert.equal(r.status, "rejected", r.reason);
      assert.equal(submitted(), 0);
    });

    it("fails closed when risk data is missing", async () => {
      const { p, ctx, submitted } = setup();
      const r = await faulted(fx.breakData, () => p.execute(fx.actions.ok, ctx));
      assert.equal(r.status, "rejected", r.reason);
      assert.ok([3, 4].includes(firstFail(r)?.n ?? 0), `stopped at gate ${firstFail(r)?.n}`);
      assert.equal(submitted(), 0);
    });

    it("keeps the risk-reducing path open while risk data is missing", { skip: fx.actions.reducing ? false : "no risk-reducing action for this venue" }, async () => {
      const { p, ctx } = setup();
      const r = await faulted(fx.breakData, () => p.preview(fx.actions.reducing!, ctx));
      const early = r.gates.filter((g) => g.n <= 4);
      assert.ok(early.length >= 4 && early.every((g) => g.pass), JSON.stringify(r.gates));
    });

    it("does not count a withdraw as risk-reducing while the account cannot be read", { skip: plugin.kind === "lending" ? false : "lending venues only" }, async () => {
      const { p, ctx, adapter, submitted } = setup();
      if (!(adapter.types as readonly string[]).includes("withdraw")) return;
      const ok = fx.actions.ok as LendingAction;
      const r = await faulted(fx.breakData, () => p.execute({ venue: ok.venue, type: "withdraw", asset: ok.asset, amount: ok.amount }, ctx));
      assert.equal(r.status, "rejected", r.reason);
      assert.equal(submitted(), 0);
    });

    it("holds an action above the auto-approve size until a human approves exactly it", async () => {
      const { p, ctx, approvals, submitted } = setup({ autoApproveBelowUsd: 0.01 });
      const held = await p.execute(fx.actions.ok, ctx);
      assert.equal(held.status, "needs-approval", held.reason);
      assert.equal(submitted(), 0);
      approvals.decide(held.approvalId!, "approved", "conformance");
      const done = await p.execute(fx.actions.ok, { ...ctx, approvalId: held.approvalId });
      assert.equal(done.status, "executed", done.reason);
      assert.equal(submitted(), 1);
    });

    it("reports a reconcile mismatch as reverted", async () => {
      const { p, ctx } = setup();
      const r = await faulted(fx.breakReconcile, () => p.execute(fx.actions.ok, ctx));
      assert.equal(r.status, "reverted", r.reason);
    });
  });
}
