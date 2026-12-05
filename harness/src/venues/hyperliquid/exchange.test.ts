import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverTypedDataAddress, type Hex } from "viem";
import { createPipeline } from "../../core/pipeline.ts";
import { loadMandate } from "../../core/mandate.ts";
import { ApprovalStore } from "../../security/approvals.ts";
import type { ActorContext, Portfolio } from "../../core/types.ts";
import { EXPIRY_SKEW_MS, createExchange, createNonceStore } from "./exchange.ts";
import type { InfoClient, OrderStatus } from "./info.ts";
import { createHyperliquidAdapter } from "./index.ts";
import { l1Hash } from "./signing.ts";

const KEY: Hex = "0x0123456789012345678901234567890123456789012345678901234567890123";
const MASTER: Hex = "0x5e9ee1089755c3435139848e47e6635505d5a13a";
const T0 = Date.parse("2026-12-05T00:00:00Z");
const tmp = () => join(mkdtempSync(join(tmpdir(), "hl-nonce-")), "data", "hl-nonce");

type Sent = { action: Record<string, any>; nonce: number; signature: { r: Hex; s: Hex; v: number }; vaultAddress: null; expiresAfter: number };
function fakeExchange(reply: (s: Sent) => unknown = () => ({ status: "ok", response: { type: "default" } })) {
  const sent: Sent[] = [];
  const f = (async (url: string, init: { body: string }) => {
    assert.match(url, /^https:\/\/api\.hyperliquid-testnet\.xyz\/exchange$/);
    const body = JSON.parse(init.body) as Sent;
    sent.push(body);
    const json = reply(body);
    if (json instanceof Error) throw json;
    return { ok: true, status: 200, json: async () => json } as Response;
  }) as unknown as typeof fetch;
  return { f, sent };
}

describe("nonces", () => {
  it("are monotonic, persisted before use, and survive a backwards clock step and a restart", () => {
    const path = tmp();
    let t = T0;
    const next = createNonceStore(path, { now: () => t });
    assert.equal(next(), T0);
    assert.equal(next(), T0 + 1);
    t = T0 - 60_000;
    assert.equal(next(), T0 + 2);
    assert.equal(readFileSync(path, "utf8"), String(T0 + 2));
    assert.equal(createNonceStore(path, { now: () => t })(), T0 + 3);
  });
});

describe("exchange client", () => {
  it("posts a signed action whose signature recovers to the agent, expiring before the request times out", async () => {
    const { f, sent } = fakeExchange(() => ({ status: "ok", response: { type: "order", data: { statuses: [{ resting: { oid: 7 } }] } } }));
    const ex = createExchange({ network: "testnet", agentKey: KEY, clock: { now: () => T0 }, noncePath: tmp(), fetch: f });
    const nonce = ex.nextNonce();
    const st = await ex.order({ a: 4, b: true, p: "3000", s: "0.01", r: false, t: { limit: { tif: "Gtc" } }, c: `0x${"11".repeat(16)}` }, nonce);
    assert.deepEqual(st, { resting: { oid: 7 } });
    const [b] = sent;
    assert.equal(b.vaultAddress, null);
    assert.ok(b.expiresAfter > T0 && b.expiresAfter < T0 + 10_000, `expiresAfter ${b.expiresAfter - T0} ms is not inside the 10 s timeout`);
    assert.deepEqual(Object.keys(b.action.orders[0]), ["a", "b", "p", "s", "r", "t", "c"]);
    const signer = await recoverTypedDataAddress({
      domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
      types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
      primaryType: "Agent",
      message: { source: "b", connectionId: l1Hash(b.action, b.nonce, null, b.expiresAfter) },
      signature: { r: b.signature.r, s: b.signature.s, v: BigInt(b.signature.v) },
    });
    assert.equal(signer, ex.agent);
  });
  it("treats any non-ok status as a failure", async () => {
    const { f } = fakeExchange(() => ({ status: "err", response: "User or API Wallet does not exist." }));
    const ex = createExchange({ network: "testnet", agentKey: KEY, clock: { now: () => T0 }, noncePath: tmp(), fetch: f });
    await assert.rejects(ex.updateLeverage(1, 2), /does not exist/);
  });
  it("only schedules the dead man's switch at least 5 s ahead, and omits time to clear it", async () => {
    const { f, sent } = fakeExchange();
    const ex = createExchange({ network: "testnet", agentKey: KEY, clock: { now: () => T0 }, noncePath: tmp(), fetch: f });
    await assert.rejects(ex.scheduleCancel(T0 + 4_999), /at least 5s/);
    await ex.scheduleCancel(T0 + 60_000);
    await ex.scheduleCancel(null);
    assert.deepEqual(sent.map((s) => s.action), [{ type: "scheduleCancel", time: T0 + 60_000 }, { type: "scheduleCancel" }]);
  });
});

describe("live adapter (testnet, fake venue)", () => {
  const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
  const ctx: ActorContext = { actor: "hl-live-test", env: "live", clock: { now: () => T0 }, mandate, mandateHash: hash };
  const portfolio = async (): Promise<Portfolio> => ({ asOf: T0, navUsd: 0, grossExposureUsd: 0, venues: [], exposure: [], risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" } });
  function liveSetup(reply: (s: Sent) => unknown, status: (cloid: string, t: number) => OrderStatus) {
    const { f, sent } = fakeExchange(reply);
    let t = T0;
    const clock = { now: () => t };
    const lookups: number[] = [];
    const sleeps: number[] = [];
    const info = {
      network: "testnet",
      market: async (coin: string) => ({ name: coin, index: 4, szDecimals: 4, maxLeverage: 25, onlyIsolated: false, delisted: false }),
      marketCtx: async () => ({ markPx: 3000, oraclePx: 3000, midPx: 3000, funding: 0 }),
      l2Book: async () => ({ coin: "ETH", time: T0, bids: [{ px: 2999.9, sz: 50 }], asks: [{ px: 3000.1, sz: 50 }] }),
      clearinghouseState: async (user: string) => (assert.equal(user, MASTER), { accountValue: 10_000, withdrawable: 10_000, positions: [] }),
      openOrders: async () => [],
      orderStatus: async (_u: string, cloid: string) => (lookups.push(t), status(cloid, t)),
    } as unknown as InfoClient;
    const sleep = async (ms: number) => void (sleeps.push(ms), (t += ms));
    const hl = createHyperliquidAdapter({ mode: "live", network: "testnet", agentKey: KEY, master: MASTER, clock, info, fetch: f, noncePath: tmp(), sleep });
    const p = createPipeline({ adapters: { hyperliquid: hl }, approvals: new ApprovalStore(ctx.clock.now), portfolio, dryRun: false });
    return { p, sent, lookups, sleeps };
  }
  const order = { venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "1", orderType: "ioc" };

  it("sets isolated leverage before the first order, sends the cloid it reports, and reconciles from the venue", async () => {
    const { p, sent } = liveSetup(
      (s) => (s.action.type === "order" ? { status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: "1", avgPx: "3000.1", oid: 9 } }] } } } : { status: "ok", response: { type: "default" } }),
      () => ({ status: "filled" }),
    );
    const r = await p.execute(order, ctx);
    assert.equal(r.status, "executed", r.reason);
    assert.deepEqual(sent[0].action, { type: "updateLeverage", asset: 4, isCross: false, leverage: 1 });
    assert.equal(sent[1].action.orders[0].c, r.ref);
    assert.equal(sent[1].action.orders[0].p, "3009");
    assert.ok(sent[1].nonce > sent[0].nonce);
    assert.equal(r.fill?.avgPx, 3000.1);
    await p.execute(order, ctx);
    assert.equal(sent.filter((s) => s.action.type === "updateLeverage").length, 1, "isolated is set once per asset");
  });

  it("on a lost response asks the venue by cloid instead of resending", async () => {
    let known = false;
    const { p, sent } = liveSetup(
      (s) => (s.action.type === "order" ? new Error("socket hang up") : { status: "ok", response: { type: "default" } }),
      () => (known ? { status: "open" } : { status: "unknownOid" }),
    );
    const lost = await p.execute(order, ctx);
    assert.equal(lost.status, "error");
    assert.match(lost.reason ?? "", /not confirmed/);
    known = true;
    const landed = await p.execute(order, ctx);
    assert.equal(landed.status, "executed", landed.reason);
    assert.equal(sent.filter((s) => s.action.type === "order").length, 2, "one send per execute, never a blind retry");
  });

  it("asks about a lost order only after its signed expiry has passed at the venue", async () => {
    const { p, sent, lookups } = liveSetup(
      (s) => (s.action.type === "order" ? new Error("socket hang up") : { status: "ok", response: { type: "default" } }),
      () => ({ status: "unknownOid" }),
    );
    const r = await p.execute(order, ctx);
    assert.equal(r.status, "error");
    const signed = sent.find((s) => s.action.type === "order")!;
    assert.ok(lookups[0] >= signed.expiresAfter + EXPIRY_SKEW_MS, `looked up ${signed.expiresAfter - lookups[0]} ms before the venue's decision was final`);
  });

  it("reports a lost order that lands late as executed, so nothing invites a second send", async () => {
    const { p, sent } = liveSetup(
      (s) => (s.action.type === "order" ? new Error("socket hang up") : { status: "ok", response: { type: "default" } }),
      (_c, t) => (t >= T0 + 3_000 ? { status: "filled" } : { status: "unknownOid" }),
    );
    const r = await p.execute(order, ctx);
    assert.equal(r.status, "executed", r.reason);
    assert.equal(sent.filter((s) => s.action.type === "order").length, 1);
  });

  it("does not wait out the expiry when the venue answered with a refusal", async () => {
    const { p, sleeps } = liveSetup(
      (s) => (s.action.type === "order" ? { status: "err", response: "Insufficient margin to place order." } : { status: "ok", response: { type: "default" } }),
      () => ({ status: "unknownOid" }),
    );
    const r = await p.execute(order, ctx);
    assert.equal(r.status, "error");
    assert.match(r.reason ?? "", /Insufficient margin/);
    assert.deepEqual(sleeps, []);
  });

  it("reads a position whose venue liquidation price is past mark as 0% away", async () => {
    const info = {
      network: "testnet",
      clearinghouseState: async () => ({ accountValue: 100, withdrawable: 0, positions: [{ coin: "ETH", szi: 1, entryPx: 3500, marginUsed: 100, leverage: { type: "isolated", value: 3 }, liquidationPx: 3010, maxLeverage: 25 }] }),
      marketCtx: async () => ({ markPx: 3000, oraclePx: 3000, midPx: 3000, funding: 0 }),
    } as unknown as InfoClient;
    const hl = createHyperliquidAdapter({ mode: "live", network: "testnet", agentKey: KEY, master: MASTER, clock: ctx.clock, info, noncePath: tmp() });
    assert.equal((await hl.snapshot()).liquidationDistancePct, 0);
  });

  it("reports a venue rejection as reverted", async () => {
    const { p } = liveSetup(
      (s) => (s.action.type === "order" ? { status: "ok", response: { type: "order", data: { statuses: [{ error: "Order price too far from oracle" }] } } } : { status: "ok", response: { type: "default" } }),
      () => ({ status: "unknownOid" }),
    );
    const r = await p.execute(order, ctx);
    assert.equal(r.status, "reverted");
    assert.match(r.reason ?? "", /too far from oracle/);
  });
});
