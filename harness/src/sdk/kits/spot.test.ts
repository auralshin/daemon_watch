import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineVenue, spotVenue } from "../index.ts";
import { instantiate, pluginSet } from "../loader.ts";
import { fakeSpot, FAKE_ACCOUNT } from "../testing/fakes.ts";
import { loadMandate, type SpotLimits } from "../../core/mandate.ts";
import { createPipeline } from "../../core/pipeline.ts";
import { wallClock, type ActorContext, type Portfolio, type SwapAction } from "../../core/types.ts";
import { ApprovalStore } from "../../security/approvals.ts";

const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const LIMITS: SpotLimits = { pairs: [["USDC", "WETH"]], max_trade_usd: 5000, max_slippage_bps: 30, max_price_deviation_vs_oracle_bps: 50 };
const ctxWith = (block: SpotLimits | null = LIMITS): ActorContext => ({ actor: "t", env: "sim", clock: wallClock, mandate: { ...mandate, venues: block ? { "fake-spot": block } : {} }, mandateHash: hash });
const ctx = ctxWith();

function setup(init: Parameters<typeof fakeSpot>[0] = {}) {
  const f = fakeSpot(init);
  const a = spotVenue({ id: "fake-spot", label: "Fake spot", env: "sim", clock: wallClock, settings: {}, secrets: { get: () => undefined }, account: FAKE_ACCOUNT }, f.connector);
  return { f, a };
}
const swap = (tokenIn: string, tokenOut: string, amountIn: string, extra: Partial<SwapAction> = {}): SwapAction => ({ venue: "fake-spot", type: "swap", tokenIn, tokenOut, amountIn, ...extra });

describe("spot kit: policy", () => {
  const { a } = setup();
  it("takes the mandate's pairs in either order and nothing else", async () => {
    assert.equal((await a.policy(swap("USDC", "WETH", "100"), ctx)).pass, true);
    assert.equal((await a.policy(swap("WETH", "USDC", "0.1"), ctx)).pass, true);
    const r = await a.policy(swap("USDC", "WBTC", "100"), ctx);
    assert.equal(r.pass, false);
    assert.equal(r.pass === false && r.nearest, "allowed pairs: USDC/WETH");
    assert.match((await a.policy(swap("WETH", "WETH", "1"), ctx)).detail, /the same/);
  });
  it("pins the recipient to the account", async () => {
    assert.match((await a.policy(swap("USDC", "WETH", "100", { recipient: "0x000000000000000000000000000000000000dead" }), ctx)).detail, /pinned/);
    assert.equal((await a.policy(swap("USDC", "WETH", "100", { recipient: FAKE_ACCOUNT }), ctx)).pass, true);
  });
  it("fails when the venue is not in the mandate, and offers no LP", async () => {
    assert.match((await a.policy(swap("USDC", "WETH", "100"), ctxWith(null))).detail, /not in the mandate/);
    assert.deepEqual(a.types, ["swap"]);
  });
});

describe("spot kit: risk", () => {
  it("fails closed without an oracle price or a quote", async () => {
    const { a, f } = setup();
    f.state.prices = { USDC: 1 };
    await assert.rejects(a.risk(swap("USDC", "WETH", "100"), ctx), /WETH oracle price is unavailable/);
    const q = setup();
    q.f.connector.quote = async () => ({ amountOut: Number.NaN });
    await assert.rejects(q.a.risk(swap("USDC", "WETH", "100"), ctx), /quote is unavailable/);
  });
  it("rejects unknown tokens, extra decimals and zero", async () => {
    const { a } = setup();
    assert.match((await a.risk(swap("USDC", "WBTC", "1"), ctx)).detail, /WBTC is not traded/);
    assert.match((await a.risk(swap("USDC", "WETH", "1.1234567"), ctx)).detail, /6 decimals/);
    assert.match((await a.risk(swap("USDC", "WETH", "0"), ctx)).detail, /above zero/);
  });
  it("caps the trade at max_trade_usd at the oracle price", async () => {
    const { a } = setup();
    const over = await a.risk(swap("WETH", "USDC", "2"), ctx);
    assert.equal(over.pass, false);
    assert.equal(over.pass === false && over.nearest, "amountIn 1.666667 WETH");
    const ok = await a.risk(swap("WETH", "USDC", "1"), ctx);
    assert.equal(ok.pass, true);
    assert.equal(ok.usdNotional, 3000);
  });
  it("reports the change in gross exposure: down when selling into a stablecoin, up when buying, none between stablecoins", async () => {
    const { a, f } = setup({ prices: { WETH: 3000, USDC: 1, DAI: 1, WBTC: 60_000 }, balances: { WETH: 10, USDC: 50_000, DAI: 50_000, WBTC: 1 } });
    f.connector.tokens = async () => [{ symbol: "WETH", decimals: 18 }, { symbol: "USDC", decimals: 6 }, { symbol: "DAI", decimals: 18 }, { symbol: "WBTC", decimals: 8 }];
    const c = ctxWith({ ...LIMITS, pairs: [["USDC", "WETH"], ["USDC", "DAI"], ["WETH", "WBTC"]] });
    const delta = async (x: SwapAction) => {
      const r = await a.risk(x, c);
      assert.equal(r.pass, true, r.detail);
      return [r.usdNotional, r.exposureDeltaUsd];
    };
    assert.deepEqual(await delta(swap("WETH", "USDC", "1")), [3000, -3000]);
    assert.deepEqual(await delta(swap("USDC", "WETH", "1000")), [1000, 1000]);
    assert.deepEqual(await delta(swap("USDC", "DAI", "1000")), [1000, 0]);
    assert.deepEqual(await delta(swap("WETH", "WBTC", "1")), [3000, 0]);
  });
  it("lets an exit into a stablecoin through the pipeline at the gross exposure cap, and still stops a buy", async () => {
    const plugin = defineVenue({ id: "fake-spot", kind: "spot", label: "Fake spot", create: (c) => spotVenue(c, fakeSpot().connector) });
    const adapters = instantiate(pluginSet([plugin]), { env: "sim", clock: wallClock, account: FAKE_ACCOUNT });
    const pf: Portfolio = { asOf: 0, navUsd: 1e6, grossExposureUsd: mandate.portfolio.max_gross_exposure_usd, venues: [], exposure: [], risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" } };
    const p = createPipeline({ adapters, approvals: new ApprovalStore(wallClock.now), portfolio: async () => pf, dryRun: false });
    assert.equal((await p.preview(swap("WETH", "USDC", "0.01"), ctx)).status, "previewed");
    assert.match((await p.preview(swap("USDC", "WETH", "30"), ctx)).reason ?? "", /gross exposure/);
  });
  it("checks the balance when the venue reports one", async () => {
    const { a } = setup({ balances: { USDC: 50 } });
    assert.match((await a.risk(swap("USDC", "WETH", "100"), ctx)).detail, /balance 50 USDC is too low/);
    assert.equal((await a.risk(swap("USDC", "WETH", "50"), ctx)).pass, true);
  });
  it("rejects a quote worse than the oracle by more than the mandate allows", async () => {
    assert.match((await setup({ rate: 0.99 }).a.risk(swap("USDC", "WETH", "100"), ctx)).detail, /100 bps worse/);
    assert.equal((await setup({ rate: 0.996 }).a.risk(swap("USDC", "WETH", "100"), ctx)).pass, true);
  });
});

describe("spot kit: build and simulate", () => {
  it("sets minOut from the slippage cap and refuses a simulated fill below it", async () => {
    const { a, f } = setup({ rate: 1 });
    const b = await a.build(swap("USDC", "WETH", "3000"), ctx);
    assert.equal((b.payload as { minAmountOut: number }).minAmountOut, 1 * (1 - 0.003));
    assert.equal((await a.simulate(b, ctx)).pass, true);
    f.state.rate = 0.99;
    assert.match((await a.simulate(b, ctx)).detail, /below minOut/);
  });
  it("keeps the oracle bound when the quote worsens between gate 4 and the build", async () => {
    const { a, f } = setup({ rate: 0.999 });
    assert.equal((await a.risk(swap("USDC", "WETH", "3000"), ctx)).pass, true);
    f.state.rate = 0.98;
    const b = await a.build(swap("USDC", "WETH", "3000"), ctx);
    assert.equal((b.payload as { minAmountOut: number }).minAmountOut, 1 * (1 - 0.005));
    assert.match((await a.simulate(b, ctx)).detail, /below minOut/);
  });
  it("never counts a swap as risk-reducing", () => {
    assert.equal(setup().a.riskReducing(swap("WETH", "USDC", "1")), false);
  });
});
