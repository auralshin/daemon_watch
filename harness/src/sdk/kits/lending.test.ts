import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineVenue, lendingVenue, type LendingAccount } from "../index.ts";
import { instantiate, pluginSet } from "../loader.ts";
import { fakeLending, FAKE_ACCOUNT } from "../testing/fakes.ts";
import { loadMandate, type LendingLimits } from "../../core/mandate.ts";
import { createPipeline } from "../../core/pipeline.ts";
import { wallClock, type ActorContext, type Built, type LendingAction, type Portfolio } from "../../core/types.ts";
import { ApprovalStore } from "../../security/approvals.ts";

const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const LIMITS: LendingLimits = { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 20_000, max_trade_usd: 50_000 };
const ctxWith = (block: LendingLimits | null = LIMITS): ActorContext => ({ actor: "t", env: "sim", clock: wallClock, mandate: { ...mandate, venues: block ? { "fake-lend": block } : {} }, mandateHash: hash });
const ctx = ctxWith();

function setup(init: Parameters<typeof fakeLending>[0] = {}) {
  const f = fakeLending(init);
  const a = lendingVenue({ id: "fake-lend", label: "Fake lending", env: "sim", clock: wallClock, settings: {}, secrets: { get: () => undefined }, account: FAKE_ACCOUNT }, f.connector);
  return { f, a };
}
const act = (type: LendingAction["type"], asset: string, amount: string, extra: Partial<LendingAction> = {}): LendingAction => ({ venue: "fake-lend", type, asset, amount, ...extra });
const acct = (collateralUsd: number, debtUsd: number, extra: Partial<LendingAccount> = {}): LendingAccount => ({ collateral: [{ asset: "WETH", usd: collateralUsd }], debt: debtUsd ? [{ asset: "USDC", usd: debtUsd }] : [], ...extra });

describe("lending kit: policy", () => {
  const { a } = setup();
  const cases: [string, LendingAction, boolean, RegExp?][] = [
    ["in scope", act("supply", "WETH", "1"), true],
    ["onBehalfOf is the account (any case)", act("supply", "WETH", "1", { onBehalfOf: FAKE_ACCOUNT.toUpperCase().replace("0X", "0x") }), true],
    ["onBehalfOf elsewhere", act("supply", "WETH", "1", { onBehalfOf: "0x000000000000000000000000000000000000dead" }), false, /onBehalfOf/],
    ['"max" on supply', act("supply", "WETH", "max"), false, /"max"/],
    ['"max" on withdraw', act("withdraw", "WETH", "max"), true],
    ["collateral without enabled", act("collateral", "WETH", "0"), false, /enabled/],
    ["collateral with enabled", act("collateral", "WETH", "0", { enabled: true }), true],
    ["zero amount", act("supply", "WETH", "0.0"), false, /above zero/],
    ["borrow outside the borrow list", act("borrow", "WETH", "1"), false, /not allowed for borrow/],
    ["supply outside the supply list", act("supply", "WBTC", "1"), false, /not allowed for supply/],
  ];
  for (const [name, x, pass, re] of cases) {
    it(`${name}: ${pass ? "passes" : "fails"}`, async () => {
      const r = await a.policy(x, ctx);
      assert.equal(r.pass, pass, r.detail);
      if (re) assert.match(r.detail, re);
    });
  }
  it("fails when the venue is not in the mandate", async () => {
    assert.match((await a.policy(act("supply", "WETH", "1"), ctxWith(null))).detail, /not in the mandate/);
  });
});

describe("lending kit: risk", () => {
  it("fails closed when a price, the account or the asset list is missing", async () => {
    const { a, f } = setup();
    f.state.faults.data = true;
    await assert.rejects(a.risk(act("supply", "WETH", "1"), ctx), /unavailable/);
    f.state.faults.data = false;
    f.state.prices = { USDC: 1 };
    await assert.rejects(a.risk(act("supply", "WETH", "1"), ctx), /WETH price is unavailable/);
    const bad = setup({ account: { collateral: [{ asset: "WETH", usd: Number.NaN }], debt: [] } });
    await assert.rejects(bad.a.risk(act("supply", "WETH", "1"), ctx), /balance is unavailable/);
  });
  it("rejects an unlisted, paused, frozen or non-borrowable asset", async () => {
    const { a, f } = setup();
    f.state.assets = [{ symbol: "WETH", decimals: 18, collateralFactorBps: 8300, borrowable: false, frozen: true }, { symbol: "USDC", decimals: 6, collateralFactorBps: 7800, borrowable: false, paused: true }];
    assert.match((await a.risk(act("supply", "WETH", "1"), ctx)).detail, /frozen/);
    assert.equal((await a.risk(act("withdraw", "WETH", "1"), ctx)).pass, true, "frozen still lets exposure out");
    assert.match((await a.risk(act("repay", "USDC", "1"), ctx)).detail, /paused/);
    f.state.assets = [{ symbol: "USDC", decimals: 6, collateralFactorBps: 7800, borrowable: false }, { symbol: "WETH", decimals: 18, collateralFactorBps: 8300, borrowable: true }];
    assert.match((await a.risk(act("borrow", "USDC", "1"), ctx)).detail, /not borrowable/);
    f.state.assets = f.state.assets.filter((x) => x.symbol !== "WETH");
    assert.match((await a.risk(act("supply", "WETH", "1"), ctx)).detail, /not listed/);
  });
  it("rejects more decimals than the asset has", async () => {
    const { a } = setup();
    assert.match((await a.risk(act("supply", "USDC", "1.1234567"), ctx)).detail, /6 decimals/);
    assert.equal((await a.risk(act("supply", "USDC", "1.123456"), ctx)).pass, true);
  });
  it("caps every action at max_trade_usd and suggests the nearest amount", async () => {
    const { a } = setup();
    const c = ctxWith({ ...LIMITS, max_trade_usd: 10_000 });
    const over = await a.risk(act("supply", "WETH", "4"), c);
    assert.equal(over.pass, false);
    assert.match(over.detail, /max_trade_usd/);
    assert.equal(over.pass === false && over.nearest, "amount 3.333333");
    const ok = await a.risk(act("supply", "WETH", "3"), c);
    assert.equal(ok.pass, true);
    assert.equal(ok.usdNotional, 9000);
  });
  it("holds borrows to the HF floor on the post-trade projection", async () => {
    // 30000 x 0.83 = 24900 weighted, 5000 debt, floor 1.5: at most 16600 debt, so 11600 more.
    const { a } = setup({ account: acct(30_000, 5000) });
    const over = await a.risk(act("borrow", "USDC", "11700"), ctx);
    assert.equal(over.pass, false);
    assert.match(over.detail, /HF floor 1.5/);
    const ok = await a.risk(act("borrow", "USDC", "11500"), ctx);
    assert.equal(ok.pass, true, ok.detail);
    assert.match(ok.detail, /HF 4.9800 -> 1.5\d+/);
  });
  it("holds total debt to max_borrow_usd", async () => {
    const { a } = setup({ account: acct(100_000, 5000) });
    assert.match((await a.risk(act("borrow", "USDC", "15500"), ctx)).detail, /max_borrow_usd/);
    assert.equal((await a.risk(act("borrow", "USDC", "14500"), ctx)).pass, true);
  });
  it("prefers the protocol's own health factor", async () => {
    // Protocol says HF 2.0 on 5000 debt: 10000 weighted, so 1666 more debt reaches 1.5, whatever the kit's estimate.
    const { a } = setup({ account: acct(30_000, 5000, { healthFactor: 2 }) });
    assert.equal((await a.risk(act("borrow", "USDC", "1700"), ctx)).pass, false);
    assert.equal((await a.risk(act("borrow", "USDC", "1600"), ctx)).pass, true);
  });
  it("holds withdrawals to the supplied balance and the HF floor", async () => {
    const { a } = setup({ account: acct(30_000, 10_000) });
    // 24900 weighted vs floor 1.5 x 10000 = 15000: at most 9900 / 0.83 = 11927 of WETH collateral may leave.
    assert.match((await a.risk(act("withdraw", "WETH", "4"), ctx)).detail, /HF floor/);
    assert.equal((await a.risk(act("withdraw", "WETH", "3.9"), ctx)).pass, true);
    const debtFree = setup({ account: acct(3000, 0) });
    assert.match((await debtFree.a.risk(act("withdraw", "WETH", "2"), ctx)).detail, /supplied balance/);
    assert.match((await debtFree.a.risk(act("withdraw", "USDC", "1"), ctx)).detail, /nothing supplied/);
  });
  it("needs debt to repay and never counts more than the debt", async () => {
    const none = setup({ account: acct(30_000, 0) });
    assert.match((await none.a.risk(act("repay", "USDC", "1"), ctx)).detail, /no USDC debt/);
    const { a } = setup({ account: acct(30_000, 500) });
    const r = await a.risk(act("repay", "USDC", "900"), ctx);
    assert.equal(r.pass, true);
    assert.equal(r.usdNotional, 500);
  });
  it("blocks turning collateral off below the floor and treats a no-op as passing", async () => {
    const { a } = setup({ account: acct(30_000, 15_000) });
    assert.match((await a.risk(act("collateral", "WETH", "0", { enabled: false }), ctx)).detail, /below the floor/);
    assert.match((await a.risk(act("collateral", "WETH", "0", { enabled: true }), ctx)).detail, /already on/);
    const free = setup({ account: acct(30_000, 0) });
    assert.equal((await free.a.risk(act("collateral", "WETH", "0", { enabled: false }), ctx)).pass, true);
  });
});

describe("lending kit: simulate, risk-reducing and snapshot", () => {
  const built = (x: LendingAction): Built => ({ venue: "fake-lend", action: x, usdNotional: 0, summary: "", payload: x });
  it("re-checks the simulated HF and debt against the mandate", async () => {
    const { a, f } = setup();
    f.connector.simulate = async () => ({ pass: true, detail: "ok", healthFactorAfter: 1.4, debtUsdAfter: 25_000 });
    assert.match((await a.simulate(built(act("borrow", "USDC", "1")), ctx)).detail, /simulated HF 1.4000 is below/);
    assert.equal((await a.simulate(built(act("supply", "WETH", "1")), ctx)).pass, true, "supply cannot lower HF");
    f.connector.simulate = async () => ({ pass: true, detail: "ok", healthFactorAfter: 1.8, debtUsdAfter: 25_000 });
    assert.match((await a.simulate(built(act("borrow", "USDC", "1")), ctx)).detail, /max_borrow_usd/);
  });
  it("counts repay as risk-reducing with no read, and withdraw only when a fresh account read shows no debt", async () => {
    const { a, f } = setup({ account: acct(30_000, 0) });
    f.state.faults.data = true;
    assert.equal(a.riskReducing(act("repay", "USDC", "1")), true, "repay needs no data");
    assert.equal(await a.riskReducing(act("withdraw", "WETH", "1")), false, "a failed read counts as debt");
    f.state.faults.data = false;
    assert.equal(await a.riskReducing(act("withdraw", "WETH", "1")), true, "no earlier read needed");
    f.state.account = acct(30_000, 10);
    assert.equal(await a.riskReducing(act("withdraw", "WETH", "1")), false, "debt that appeared since the last read counts");
    assert.equal(await a.riskReducing(act("borrow", "USDC", "1")), false);
  });
  it("does not let a withdraw past the kill switch on a debt-free answer from before a borrow filled", async () => {
    const f = fakeLending({ account: acct(30_000, 0) });
    let paused = false;
    const plugin = defineVenue({ id: "fake-lend", kind: "lending", label: "Fake lending", create: (c) => lendingVenue(c, f.connector) });
    const adapters = instantiate(pluginSet([plugin]), { env: "sim", clock: wallClock, account: FAKE_ACCOUNT, paused: () => paused });
    const pf: Portfolio = { asOf: 0, navUsd: 1e6, grossExposureUsd: 0, venues: [], exposure: [], risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" } };
    const p = createPipeline({ adapters, approvals: new ApprovalStore(wallClock.now), portfolio: async () => pf, dryRun: false });
    const withdraw = act("withdraw", "WETH", "0.1");
    assert.equal((await p.preview(withdraw, ctx)).status, "previewed");
    assert.equal((await p.execute(act("borrow", "USDC", "200"), ctx)).status, "executed");
    f.state.account = acct(30_000, 200); // the borrow filled
    paused = true;
    const r = await p.execute(withdraw, ctx);
    assert.equal(r.status, "rejected");
    assert.match(r.reason ?? "", /kill switch/);
    f.state.account = acct(30_000, 0);
    assert.equal((await p.execute(withdraw, ctx)).status, "executed", "a debt-free withdraw still passes the kill switch");
  });
  it("reports signed positions and HF, and an error instead of throwing", async () => {
    const { a, f } = setup({ account: acct(30_000, 5000) });
    const s = await a.snapshot();
    assert.deepEqual(s.positions.map((p) => [p.label, p.usd]), [["WETH supplied", 30_000], ["USDC debt", -5000]]);
    assert.ok(Math.abs(s.healthFactor! - 4.98) < 1e-9);
    assert.equal(s.equityUsd, 25_000);
    f.state.faults.data = true;
    assert.match((await a.snapshot()).error ?? "", /unavailable/);
  });
});
