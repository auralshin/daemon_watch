import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPipeline, type FeedRecord } from "./pipeline.ts";
import { loadMandate } from "./mandate.ts";
import { ApprovalStore } from "../security/approvals.ts";
import type { Action, ActorContext, LendingAction, Portfolio, VenueAdapter } from "./types.ts";

const { mandate, hash } = loadMandate(new URL("../../mandate.json", import.meta.url));
let t = Date.parse("2026-12-05T00:00:00Z");
const clock = { now: () => t };
const ctx: ActorContext = { actor: "test-agent", env: "sim", clock, mandate, mandateHash: hash };

function fakeAdapter(over: Partial<VenueAdapter> = {}): VenueAdapter & { submitted: number } {
  const a = {
    submitted: 0,
    id: "uniswap-v4" as const,
    kind: "spot" as const,
    label: "fake",
    env: "sim" as const,
    types: ["swap"] as const,
    policy: async () => ({ pass: true as const, detail: "ok" }),
    risk: async (x: Action) => ({ pass: true as const, detail: "ok", usdNotional: Number((x as { amountIn: string }).amountIn) }),
    build: async (x: Action) => ({ venue: "uniswap-v4" as const, action: x, usdNotional: 0, summary: "built", payload: {} }),
    simulate: async () => ({ pass: true, detail: "sim ok" }),
    submit: async () => {
      a.submitted++;
      return { ref: "r1", txHash: "0xabc" };
    },
    reconcile: async () => ({ pass: true, detail: "filled" }),
    snapshot: async () => ({ venue: "uniswap-v4" as const, env: "sim" as const, label: "fake", positions: [] }),
    riskReducing: () => false,
    ...over,
  };
  return a as VenueAdapter & { submitted: number };
}

function lendingAdapter(over: Partial<VenueAdapter> = {}) {
  return fakeAdapter({
    id: "aave-v3",
    kind: "lending",
    types: ["supply", "withdraw", "borrow", "repay", "collateral"],
    risk: async (x: Action) => ({ pass: true as const, detail: "ok", usdNotional: Number((x as LendingAction).amount) }),
    build: async (x: Action) => ({ venue: "aave-v3", action: x, usdNotional: 0, summary: "built", payload: {} }),
    ...over,
  });
}
const lend = (type: LendingAction["type"], amount = "1000", asset = type === "borrow" || type === "repay" ? "USDC" : "WETH") => ({ venue: "aave-v3", type, asset, amount });

const pf = (over: Partial<Portfolio["risk"]> = {}, gross = 0): Portfolio => ({
  asOf: 0, navUsd: 100_000, grossExposureUsd: gross, venues: [], exposure: [],
  risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok", ...over },
});

function setup(adapter = fakeAdapter(), portfolio = pf()) {
  const feed: FeedRecord[] = [];
  const approvals = new ApprovalStore(clock.now);
  const p = createPipeline({ adapters: { [adapter.id]: adapter }, approvals, portfolio: async () => portfolio, record: (e) => feed.push(e), dryRun: false });
  return { p, feed, approvals, adapter };
}

const swap = (amountIn = "1000", extra: Record<string, unknown> = {}) => ({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn, ...extra });

describe("gate 1: schema", () => {
  it("rejects hidden characters anywhere in the action", async () => {
    const { p } = setup();
    const r = await p.execute(swap("1000", { rationale: "rebalance\u{E0041}\u{E0042}" }), ctx);
    assert.equal(r.status, "rejected");
    assert.match(r.gates[0].detail, /hidden characters in field "rationale"/);
  });
  it("rejects a look-alike ticker (Cyrillic S)", async () => {
    const { p } = setup();
    const r = await p.preview({ ...swap(), tokenIn: "UЅDC" }, ctx);
    assert.equal(r.gates[0].pass, false);
  });
  it("rejects raw calldata and unknown fields", async () => {
    const { p } = setup();
    assert.equal((await p.preview({ ...swap(), data: "0xdeadbeef" }, ctx)).gates[0].pass, false);
    assert.equal((await p.preview({ to: "0x0000000000000000000000000000000000000001", data: "0x" }, ctx)).gates[0].pass, false);
  });
  it("rejects a venue that is not connected", async () => {
    const { p } = setup();
    const r = await p.preview({ venue: "aave-v3", type: "supply", asset: "WETH", amount: "1" }, ctx);
    assert.match(r.gates[0].detail, /not connected/);
  });
  it("records the rejection even when a malformed field cannot be printed", async () => {
    const { p, feed } = setup();
    for (const bad of [{ venue: "uniswap-v4", type: "lp-add", pair: "x" }, { venue: "aave-v3", type: "supply", asset: { toString: 1 }, amount: "1" }]) {
      assert.equal((await p.execute(bad, ctx)).status, "rejected");
    }
    assert.deepEqual(feed.map((e) => e.status), ["rejected", "rejected"]);
  });
});

describe("gates 2-4", () => {
  it("rate-limits take actions per actor, counting only executes", async () => {
    const { p } = setup();
    for (let i = 0; i < mandate.portfolio.max_actions_per_minute; i++) await p.preview(swap("10"), ctx);
    for (let i = 0; i < mandate.portfolio.max_actions_per_minute; i++) await p.execute(swap("10"), ctx);
    const r = await p.execute(swap("10"), ctx);
    assert.equal(r.gates.find((g) => !g.pass)?.n, 2);
    t += 61_000;
    assert.equal((await p.execute(swap("10"), ctx)).status, "executed");
  });
  it("fails closed when a risk input is missing, unless the action reduces risk", async () => {
    const boom = async () => {
      throw new Error("oracle down");
    };
    const { p } = setup(fakeAdapter({ risk: boom }));
    assert.equal((await p.execute(swap(), ctx)).gates.find((g) => !g.pass)?.n, 4);
    const r = setup(lendingAdapter({ risk: boom, riskReducing: () => true }));
    assert.equal((await r.p.execute(lend("repay"), ctx)).status, "executed");
  });
  it("only lets a kind's reducing types claim risk reduction, and a throwing check counts as no", async () => {
    const boom = async () => {
      throw new Error("oracle down");
    };
    const failedAt = async (a: ReturnType<typeof fakeAdapter>, x: unknown) => (await setup(a).p.execute(x, ctx)).gates.find((g) => !g.pass)?.n;
    assert.equal(await failedAt(fakeAdapter({ risk: boom, riskReducing: async () => true }), swap()), 4, "a spot swap never reduces");
    assert.equal(await failedAt(lendingAdapter({ risk: boom, riskReducing: () => true }), lend("borrow")), 4, "a borrow never reduces");
    assert.equal(await failedAt(lendingAdapter({ risk: boom, riskReducing: async () => { throw new Error("read failed"); } }), lend("repay")), 4);
    assert.equal(await failedAt(lendingAdapter({ risk: boom, riskReducing: () => { throw new Error("read failed"); } }), lend("repay")), 4);
  });
  it("awaits an async riskReducing before gates 2-3, so a fill changes the next classification", async () => {
    let debt = 0;
    const { p } = setup(lendingAdapter({
      riskReducing: async (x: Action) => x.type === "repay" || (x.type === "withdraw" && debt === 0),
      reconcile: async (_s, b) => {
        const x = b.action as LendingAction;
        if (x.type === "borrow") debt += Number(x.amount);
        return { pass: true, detail: "filled" };
      },
    }));
    const big = lend("withdraw", String(mandate.portfolio.auto_approve_below_usd + 1000));
    assert.equal((await p.execute(big, ctx)).status, "executed", "a debt-free withdraw reduces risk: no hold");
    assert.equal((await p.execute(lend("borrow", "100"), ctx)).status, "executed");
    assert.equal((await p.execute(big, ctx)).status, "needs-approval", "with debt the same withdraw adds risk");
  });
  it("rejects an action whose cached 'reduces' turns false once risk() re-reads the venue", async () => {
    let debt = 0;
    let debtFree: boolean | undefined;
    const { p, adapter } = setup(lendingAdapter({
      riskReducing: (x: Action) => x.type === "repay" || (x.type === "withdraw" && debtFree === true),
      risk: async (x: Action) => {
        debtFree = debt === 0;
        return { pass: true as const, detail: "ok", usdNotional: Number((x as LendingAction).amount) };
      },
      reconcile: async (_s, b) => {
        const x = b.action as LendingAction;
        if (x.type === "borrow") debt += Number(x.amount);
        return { pass: true, detail: "filled" };
      },
    }));
    const big = lend("withdraw", String(mandate.portfolio.auto_approve_below_usd + 1000));
    await p.preview(big, ctx);
    assert.equal((await p.execute(lend("borrow", "200"), ctx)).status, "executed");
    const r = await p.execute(big, ctx);
    assert.match(r.reason ?? "", /no longer reduces risk/);
    assert.equal(adapter.submitted, 1);
    assert.equal((await p.execute(big, ctx)).status, "needs-approval");
  });
  it("blocks new risk when the drawdown breaker has tripped", async () => {
    const { p } = setup(fakeAdapter(), pf({ breaker: "tripped", drawdown24hPct: 2.4 }));
    const r = await p.execute(swap(), ctx);
    assert.match(r.reason ?? "", /breaker/);
  });
  it("blocks when gross exposure would pass the portfolio cap", async () => {
    const { p } = setup(fakeAdapter(), pf({}, mandate.portfolio.max_gross_exposure_usd - 500));
    assert.match((await p.execute(swap("1000"), ctx)).reason ?? "", /gross exposure/);
  });
  it("counts only added exposure against the cap, so an exit is never trapped", async () => {
    const cap = mandate.portfolio.max_gross_exposure_usd;
    const withDelta = (sign: number) => fakeAdapter({ risk: async (x: Action) => {
      const usd = Number((x as { amountIn: string }).amountIn);
      return { pass: true as const, detail: "ok", usdNotional: usd, exposureDeltaUsd: sign * usd };
    } });
    for (const gross of [cap - 500, cap + 10_000]) assert.equal((await setup(withDelta(-1), pf({}, gross)).p.execute(swap("1000"), ctx)).status, "executed", `exit at gross ${gross}`);
    assert.equal((await setup(withDelta(0), pf({}, cap + 10_000)).p.execute(swap("1000"), ctx)).status, "executed", "a rotation adds nothing");
    assert.match((await setup(withDelta(1), pf({}, cap - 500)).p.execute(swap("1000"), ctx)).reason ?? "", /gross exposure would be \$150500/);
  });
  it("fails closed on an exposure change outside the notional, and on NaN portfolio numbers", async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1001, 1001]) {
      const { p } = setup(fakeAdapter({ risk: async () => ({ pass: true as const, detail: "ok", usdNotional: 1000, exposureDeltaUsd: bad }) }));
      assert.match((await p.execute(swap("1000"), ctx)).reason ?? "", /failing closed: uniswap-v4 reported an exposure change/, String(bad));
    }
    for (const bad of [Number.NaN, -5]) {
      const { p } = setup(fakeAdapter({ risk: async () => ({ pass: true as const, detail: "ok", usdNotional: bad }) }));
      assert.match((await p.execute(swap("1000"), ctx)).reason ?? "", /invalid USD notional/, String(bad));
    }
    assert.match((await setup(fakeAdapter(), pf({}, Number.NaN)).p.execute(swap("1000"), ctx)).reason ?? "", /gross exposure/);
  });
  it("keeps the daily turnover across a restart, and forgets it after a day", async () => {
    const dir = mkdtempSync(join(tmpdir(), "core-turnover-"));
    const tight = { ...ctx, mandate: { ...mandate, portfolio: { ...mandate.portfolio, max_daily_turnover_usd: 5000 } } };
    const boot = () => createPipeline({ adapters: { "uniswap-v4": fakeAdapter() }, approvals: new ApprovalStore(clock.now), portfolio: async () => pf(), dryRun: false, dataDir: dir });
    assert.equal((await boot().execute(swap("3000"), tight)).status, "executed");
    assert.match((await boot().execute(swap("3000"), tight)).reason ?? "", /daily turnover cap/, "a restart keeps today's turnover");
    t += 86_400_001;
    assert.equal((await boot().execute(swap("3000"), tight)).status, "executed");
    boot();
    assert.equal(readFileSync(join(dir, "turnover.jsonl"), "utf8").trim().split("\n").length, 1, "events older than a day are pruned at load");
  });
  it("counts turnover another process on the same state dir saved, without counting its own fills twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "core-turnover-"));
    const tight = { ...ctx, mandate: { ...mandate, portfolio: { ...mandate.portfolio, max_daily_turnover_usd: 5000 } } };
    const boot = () => createPipeline({ adapters: { "uniswap-v4": fakeAdapter() }, approvals: new ApprovalStore(clock.now), portfolio: async () => pf(), dryRun: false, dataDir: dir });
    const a = boot();
    const b = boot();
    assert.equal((await a.execute(swap("2000"), tight)).status, "executed");
    assert.equal((await a.execute(swap("2000"), tight)).status, "executed");
    assert.match((await b.execute(swap("2000"), tight)).reason ?? "", /daily turnover cap/);
    assert.equal(b.turnoverUsd(t), 4000);
    assert.equal(boot().turnoverUsd(t), 4000, "a restart reports the saved turnover");
  });
  it("reports a fill whose turnover could not be saved as executed, then fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "core-turnover-"));
    const p = createPipeline({ adapters: { "uniswap-v4": fakeAdapter() }, approvals: new ApprovalStore(clock.now), portfolio: async () => pf(), dryRun: false, dataDir: join(dir, "data") });
    rmSync(dir, { recursive: true });
    assert.equal((await p.execute(swap("10"), ctx)).status, "executed");
    assert.match((await p.execute(swap("10"), ctx)).reason ?? "", /turnover log could not be written/);
  });
  it("runs executes one at a time, so parallel calls cannot all pass a check made before any of them fills", async () => {
    let pos = 0;
    const { p } = setup(fakeAdapter({
      risk: async (x: Action) => {
        const usd = Number((x as { amountIn: string }).amountIn);
        return pos + usd > 3000 ? { pass: false as const, detail: "position cap" } : { pass: true as const, detail: "ok", usdNotional: usd };
      },
      reconcile: async (_s, b) => {
        await new Promise((r) => setTimeout(r, 5));
        pos += Number((b.action as { amountIn: string }).amountIn);
        return { pass: true, detail: "filled" };
      },
    }));
    const rs = await Promise.all(Array.from({ length: 6 }, () => p.execute(swap("1000"), { ...ctx, actor: "parallel" })));
    assert.deepEqual(rs.map((r) => r.status).sort(), ["executed", "executed", "executed", "rejected", "rejected", "rejected"]);
    assert.equal(pos, 3000);
  });
  it("caps what public callers spend of the daily turnover and leaves the rest to everyone else", async () => {
    const approvals = new ApprovalStore(clock.now);
    const p = createPipeline({ adapters: { "uniswap-v4": fakeAdapter() }, approvals, portfolio: async () => pf(), dryRun: false, publicTurnoverShare: 0.01 });
    const visitor = { ...ctx, actor: "visitor", publicCaller: true };
    const share = mandate.portfolio.max_daily_turnover_usd * 0.01;
    assert.equal((await p.execute(swap(String(share - 2000)), visitor)).status, "executed");
    const r = await p.execute(swap("2500"), visitor);
    assert.match(r.reason ?? "", /public callers' share/);
    assert.equal((await p.execute(swap("2000"), { ...ctx, actor: "operator" })).status, "executed");
  });
  it("refuses new risk after the mandate expires", async () => {
    const { p } = setup();
    const late = { ...ctx, clock: { now: () => Date.parse(mandate.expires) + 1 } };
    assert.match((await p.execute(swap(), late)).reason ?? "", /expired/);
  });
});

describe("approvals", () => {
  it("holds an action above the auto-approve size until a human approves exactly that action", async () => {
    const { p, approvals, adapter } = setup();
    const big = swap("4500");
    const held = await p.execute(big, ctx);
    assert.equal(held.status, "needs-approval");
    assert.equal(adapter.submitted, 0);
    approvals.decide(held.approvalId!, "approved", "risk-lead");
    const swapped = await p.execute(swap("4900"), { ...ctx, approvalId: held.approvalId });
    assert.equal(swapped.status, "needs-approval", "a different action is not approved");
    const ok = await p.execute({ ...big, rationale: "different words are fine" }, { ...ctx, approvalId: held.approvalId });
    assert.equal(ok.status, "executed");
    assert.equal((await p.execute(big, { ...ctx, approvalId: held.approvalId })).status, "needs-approval", "approvals spend once");
  });
});

describe("gates 5-8", () => {
  it("never submits when simulation fails", async () => {
    const { p, adapter } = setup(fakeAdapter({ simulate: async () => ({ pass: false, detail: "would revert" }) }));
    const r = await p.execute(swap(), ctx);
    assert.equal(r.gates.find((g) => !g.pass)?.n, 6);
    assert.equal(adapter.submitted, 0);
  });
  it("reports a reconcile mismatch as reverted, with the venue as the layer", async () => {
    const { p, feed } = setup(fakeAdapter({ reconcile: async () => ({ pass: false, detail: "fill differs" }) }));
    assert.equal((await p.execute(swap(), ctx)).status, "reverted");
    assert.equal(feed.at(-1)?.status, "reverted");
  });
  it("dry-run passes every gate and submits nothing", async () => {
    const adapter = fakeAdapter();
    const p = createPipeline({ adapters: { "uniswap-v4": adapter }, approvals: new ApprovalStore(clock.now), portfolio: async () => pf(), dryRun: true });
    assert.equal((await p.execute(swap(), ctx)).status, "dry-run");
    assert.equal(adapter.submitted, 0);
  });
});
