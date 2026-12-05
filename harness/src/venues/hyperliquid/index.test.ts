import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPipeline } from "../../core/pipeline.ts";
import { loadMandate } from "../../core/mandate.ts";
import { ApprovalStore } from "../../security/approvals.ts";
import type { ActorContext, Portfolio } from "../../core/types.ts";
import type { Book, InfoClient, MarketCtx } from "./info.ts";
import { createHyperliquidAdapter } from "./index.ts";

const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const T0 = Date.parse("2026-12-05T00:00:00Z");

/** Deterministic market: ETH around 3000, BTC listed but not in the mandate's way, SOL listed but not allowed. */
function fakeMarket() {
  const s = {
    down: false,
    ctx: { markPx: 3000, oraclePx: 3000, midPx: 3000, funding: 0.0000125 } as MarketCtx,
    book: {
      coin: "ETH",
      time: T0,
      bids: [{ px: 2999.9, sz: 5 }, { px: 2999.5, sz: 10 }, { px: 2998, sz: 20 }],
      asks: [{ px: 3000.1, sz: 5 }, { px: 3000.5, sz: 10 }, { px: 3002, sz: 20 }],
    } as Book,
  };
  const universe = ["BTC", "ETH", "SOL"];
  const guard = () => {
    if (s.down) throw new Error("info down");
  };
  const info = {
    network: "mainnet",
    async market(coin: string) {
      guard();
      const index = universe.indexOf(coin);
      if (index < 0) throw new Error(`no perp ${coin}`);
      return { name: coin, index, szDecimals: coin === "BTC" ? 5 : 4, maxLeverage: 25, onlyIsolated: false, delisted: false };
    },
    async marketCtx() {
      guard();
      return s.ctx;
    },
    async l2Book() {
      guard();
      return s.book;
    },
  } as unknown as InfoClient;
  return { s, info };
}

function setup() {
  let t = T0;
  const clock = { now: () => t };
  const m = fakeMarket();
  const hl = createHyperliquidAdapter({ mode: "paper", network: "mainnet", clock, info: m.info, paperEquityUsd: 10_000 });
  const portfolio = async (): Promise<Portfolio> => ({
    asOf: t, navUsd: 10_000, grossExposureUsd: 0, venues: [], exposure: [],
    risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" },
  });
  const p = createPipeline({ adapters: { hyperliquid: hl }, approvals: new ApprovalStore(clock.now), portfolio, dryRun: false });
  const ctx: ActorContext = { actor: "hl-test", env: "paper", clock, mandate, mandateHash: hash };
  return { p, hl, ctx, m, advance: (ms: number) => (t += ms) };
}

const ioc = (side: "buy" | "sell", size: string, extra: Record<string, unknown> = {}) => ({ venue: "hyperliquid", type: "order", market: "ETH", side, size, orderType: "ioc", ...extra });
const failedGate = (r: { gates: { n: number; pass: boolean }[] }) => r.gates.find((g) => !g.pass)?.n;

describe("hyperliquid paper adapter through the gate pipeline", () => {
  it("runs leverage, IOC, resting ALO, cancel and a reduce-only close end to end", async () => {
    const { p, hl, ctx, m } = setup();

    assert.equal((await p.execute({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 3 }, ctx)).status, "executed");

    const buy = await p.execute(ioc("buy", "1"), ctx);
    assert.equal(buy.status, "executed", buy.reason);
    assert.match(buy.ref!, /^0x[0-9a-f]{32}$/);
    assert.equal(buy.fill?.filledSz, 1);
    assert.equal(buy.fill?.avgPx, 3000.1);

    let snap = await hl.snapshot();
    assert.equal(snap.env, "paper");
    assert.equal(snap.positions.length, 1);
    assert.equal(snap.positions[0].usd, 3000);
    assert.ok(snap.liquidationDistancePct! > mandate.venues.hyperliquid!.min_liquidation_distance_pct);
    assert.ok(Math.abs(snap.equityUsd! - (10_000 - 0.1 - 3000.1 * 0.00045)) < 1e-6);

    const alo = await p.execute({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.5", orderType: "alo", price: "2995" }, ctx);
    assert.equal(alo.status, "executed", alo.reason);
    assert.equal(alo.fill?.status, "resting");
    assert.deepEqual((await hl.openOrders()).map((o) => o.cloid), [alo.ref]);

    // The market trades through the resting bid: the next poll fills it as maker.
    m.s.book = { ...m.s.book, bids: [{ px: 2993, sz: 5 }], asks: [{ px: 2994.5, sz: 5 }, { px: 2995, sz: 10 }] };
    m.s.ctx = { ...m.s.ctx, markPx: 2994, oraclePx: 2994, midPx: 2993.75 };
    snap = await hl.snapshot();
    assert.equal(snap.positions[0].detail.size, 1.5);
    assert.equal((await hl.openOrders()).length, 0);

    const resting = await p.execute({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.5", orderType: "limit", price: "2985" }, ctx);
    assert.equal(resting.fill?.status, "resting");
    const cancel = await p.execute({ venue: "hyperliquid", type: "cancel", market: "ETH", cloid: resting.ref }, ctx);
    assert.equal(cancel.status, "executed", cancel.reason);
    assert.equal((await hl.openOrders()).length, 0);

    const close = await p.execute(ioc("sell", "1.5", { reduceOnly: true }), ctx);
    assert.equal(close.status, "executed", close.reason);
    assert.equal((await hl.snapshot()).positions.length, 0);
  });

  it("reports the fill price without float noise", async () => {
    const { p, ctx, m } = setup();
    m.s.book = { ...m.s.book, bids: [{ px: 1650, sz: 50 }], asks: [{ px: 1650.3, sz: 50 }] };
    m.s.ctx = { markPx: 1650, oraclePx: 1650, midPx: 1650.15, funding: 0 };
    const r = await p.execute(ioc("buy", "0.0121"), ctx);
    assert.equal(r.status, "executed", r.reason);
    assert.equal(r.fill?.avgPx, 1650.3);
  });

  it("previews without touching the paper account", async () => {
    const { p, hl, ctx } = setup();
    const r = await p.preview(ioc("buy", "1"), ctx);
    assert.equal(r.status, "previewed");
    assert.match(r.gates.find((g) => g.n === 6)!.detail, /expected fill 1\/1 at avg 3000.1/);
    assert.equal((await hl.snapshot()).positions.length, 0);
  });

  it("stops what the mandate does not allow, at the right gate", async () => {
    const { p, ctx } = setup();
    assert.equal(failedGate(await p.execute({ ...ioc("buy", "1"), market: "SOL" }, ctx)), 3);
    assert.equal(failedGate(await p.execute({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 5 }, ctx)), 4);
    assert.equal(failedGate(await p.execute({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "1", orderType: "limit", price: "2950" }, ctx)), 4);
    assert.equal(failedGate(await p.execute(ioc("sell", "1", { reduceOnly: true }), ctx)), 4, "reduce-only with no position");
    assert.equal(failedGate(await p.execute({ venue: "hyperliquid", type: "cancel", market: "ETH", cloid: `0x${"ab".repeat(16)}` }, ctx)), 6);
  });

  it("refuses resting orders that would stack past the position cap", async () => {
    const { p, ctx } = setup();
    await p.execute({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 3 }, ctx);
    const alo = (price: string) => ({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "1.3", orderType: "alo", price });
    assert.equal((await p.execute(alo("2995"), ctx)).status, "executed");
    assert.equal((await p.execute(alo("2994"), ctx)).status, "executed");
    const third = await p.execute(alo("2993"), ctx);
    assert.equal(failedGate(third), 4);
    assert.match(third.reason ?? "", /with resting orders/);
  });

  it("leaves non-finite snapshot fields out so JSON never carries null", async () => {
    const { hl } = setup();
    const snap = await hl.snapshot();
    assert.equal("liquidationDistancePct" in snap, false);
    assert.equal(snap.leverage, 0);
  });

  it("holds an order above the auto-approve size for a human", async () => {
    const { p, ctx } = setup();
    const r = await p.execute(ioc("buy", "1.4"), ctx);
    assert.equal(r.status, "needs-approval");
    assert.ok(r.approvalId);
  });

  it("fails closed for new risk when market data is down, but still lets a cancel through", async () => {
    const { p, ctx, m } = setup();
    const resting = await p.execute({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.5", orderType: "alo", price: "2990" }, ctx);
    m.s.down = true;
    assert.equal((await p.execute(ioc("buy", "1"), ctx)).status, "rejected");
    assert.equal((await p.execute({ venue: "hyperliquid", type: "cancel", market: "ETH", cloid: resting.ref }, ctx)).status, "executed");
  });

  it("checks a leverage raise against the current mark, not the last polled one", async () => {
    const { p, hl, ctx, m } = setup();
    assert.equal((await p.execute(ioc("buy", "1"), ctx)).status, "executed");
    m.s.ctx = { ...m.s.ctx, markPx: 2700 };
    await hl.snapshot();
    m.s.ctx = { ...m.s.ctx, markPx: 3300 };
    const r = await p.execute({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 3 }, ctx);
    assert.equal(r.status, "executed", r.reason);
  });

  it("settles hourly funding on poll", async () => {
    const { p, hl, ctx, m, advance } = setup();
    await p.execute(ioc("buy", "1"), ctx);
    m.s.ctx = { ...m.s.ctx, funding: 0.0001 };
    advance(3_600_000);
    const snap = await hl.snapshot();
    assert.ok(Math.abs((snap.positions[0].detail.fundingUsd as number) + 0.3) < 1e-9);
  });
});

describe("hyperliquid paper state on disk", () => {
  const portfolio = async (): Promise<Portfolio> => ({
    asOf: 0, navUsd: 10_000, grossExposureUsd: 0, venues: [], exposure: [],
    risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" },
  });

  it("keeps cash, positions, resting orders, leverage and the funding clock across a restart", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "hl-paper-")), "data", "hl-paper.json");
    let t = T0;
    const clock = { now: () => t };
    const m = fakeMarket();
    const first = createHyperliquidAdapter({ mode: "paper", network: "mainnet", clock, info: m.info, paperEquityUsd: 10_000, paperStatePath: path });
    const p = createPipeline({ adapters: { hyperliquid: first }, approvals: new ApprovalStore(clock.now), portfolio, dryRun: false });
    const ctx: ActorContext = { actor: "hl-test", env: "paper", clock, mandate, mandateHash: hash };
    await p.execute({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 3 }, ctx);
    assert.equal((await p.execute(ioc("buy", "1"), ctx)).status, "executed");
    const alo = await p.execute({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.5", orderType: "alo", price: "2995" }, ctx);
    assert.equal(alo.fill?.status, "resting");
    const before = await first.snapshot();
    assert.equal(statSync(path).mode & 0o777, 0o600);

    // Down for two funding hours; a fresh equity setting must not reset the account.
    t += 2 * 3_600_000 + 1;
    m.s.ctx = { ...m.s.ctx, funding: 0.0001 };
    const second = createHyperliquidAdapter({ mode: "paper", network: "mainnet", clock, info: m.info, paperEquityUsd: 50_000, paperStatePath: path });
    assert.deepEqual((await second.openOrders()).map((o) => o.cloid), [alo.ref]);
    let snap = await second.snapshot();
    assert.equal(snap.positions[0].detail.size, 1);
    assert.equal(snap.positions[0].detail.leverage, 3);
    assert.ok(Math.abs((snap.positions[0].detail.fundingUsd as number) + 0.6) < 1e-9, "1 ETH x 3000 x 0.0001 x 2 hours");
    assert.ok(Math.abs(snap.equityUsd! - (before.equityUsd! - 0.6)) < 1e-9);

    m.s.book = { ...m.s.book, bids: [{ px: 2993, sz: 5 }], asks: [{ px: 2994.5, sz: 5 }, { px: 2995, sz: 10 }] };
    snap = await second.snapshot();
    assert.equal(snap.positions[0].detail.size, 1.5, "the resting order still fills after the restart");
    assert.equal((await second.openOrders()).length, 0);
  });

  it("refuses an unreadable state file instead of starting over with fresh equity", () => {
    const path = join(mkdtempSync(join(tmpdir(), "hl-paper-")), "hl-paper.json");
    writeFileSync(path, '{"cash": "lots"}');
    assert.throws(() => createHyperliquidAdapter({ mode: "paper", network: "mainnet", clock: { now: () => T0 }, info: fakeMarket().info, paperStatePath: path }), /paper state .* is unreadable/);
  });
});

describe("hyperliquid adapter configuration", () => {
  it("refuses live trading on mainnet and live mode without keys", () => {
    const clock = { now: () => T0 };
    assert.throws(() => createHyperliquidAdapter({ mode: "live", network: "mainnet", clock, agentKey: "0x01", master: "0x02" }), /testnet-only/);
    assert.throws(() => createHyperliquidAdapter({ mode: "live", network: "testnet", clock }), /HL_AGENT_KEY/);
  });
  it("marks only cancels and reduce-only orders as risk-reducing", () => {
    const hl = createHyperliquidAdapter({ mode: "paper", network: "mainnet", clock: { now: () => T0 }, info: fakeMarket().info });
    assert.equal(hl.riskReducing({ venue: "hyperliquid", type: "cancel", market: "ETH", cloid: "0x" }), true);
    assert.equal(hl.riskReducing({ venue: "hyperliquid", type: "order", market: "ETH", side: "sell", size: "1", orderType: "ioc", reduceOnly: true }), true);
    assert.equal(hl.riskReducing({ venue: "hyperliquid", type: "order", market: "ETH", side: "sell", size: "1", orderType: "ioc" }), false);
    assert.equal(hl.riskReducing({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 1 }), false);
  });
});
