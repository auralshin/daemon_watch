import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../../core/mandate.ts";
import type { ActorContext, LpAction, SwapAction } from "../../core/types.ts";
import { SimClock } from "../clock.ts";
import { Market } from "../market.ts";
import { schedule } from "../scenarios.ts";
import { Ledger } from "./common.ts";
import { createSimAmm, lpUnit, lvrRate, POOL_FEE } from "./amm.ts";

const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const T0 = Date.UTC(2026, 5, 1);

function setup(o: { impactMult?: number; scenarios?: ReturnType<typeof schedule> } = {}) {
  const clock = new SimClock(T0);
  const market = new Market({ market: "ETH", intervalMs: 3_600_000, clock, scenarios: o.scenarios });
  market.setMid(2000);
  const ledger = new Ledger(100_000);
  const amm = createSimAmm({ market, ledger, impactMult: o.impactMult });
  const ctx: ActorContext = { actor: "t", env: "sim", clock, mandate, mandateHash: hash };
  return { clock, market, ledger, amm, ctx };
}
const swap = (tokenIn: string, tokenOut: string, amountIn: string): SwapAction => ({ venue: "uniswap-v4", type: "swap", tokenIn, tokenOut, amountIn });
const lp = (type: LpAction["type"], lowerPx: string, upperPx: string, amountUsd: string): LpAction => ({ venue: "uniswap-v4", type, pair: ["USDC", "WETH"], lowerPx, upperPx, amountUsd });

describe("sim uniswap v4", () => {
  it("round trip X -> Y -> X returns at most X(1 - f)^2", () => {
    for (const k of [0, 1]) {
      const { amm, ledger } = setup({ impactMult: k });
      amm.direct(swap("USDC", "WETH", "4000"));
      const weth = amm.positions()[0].size;
      amm.direct(swap("WETH", "USDC", String(weth)));
      const back = ledger.cash - 96_000;
      assert.ok(back <= 4000 * (1 - POOL_FEE) ** 2 + 1e-6, `impactMult ${k}: ${back}`);
      if (k === 0) assert.ok(Math.abs(back - 4000 * (1 - POOL_FEE) ** 2) < 1e-6);
    }
  });

  it("bigger swaps pay more impact (monotonic)", async () => {
    const { amm, ctx } = setup();
    let prev = -1;
    for (const x of ["1000", "10000", "100000", "1000000"]) {
      const b = await amm.adapter.build(swap("USDC", "WETH", x), ctx);
      const bps = Number(/impact ([\d.]+) bps/.exec(b.summary)![1]);
      assert.ok(bps > prev);
      prev = bps;
    }
  });

  it("LP: value equals the deposit at entry, then follows the closed form; all WETH below range", () => {
    const { amm, market } = setup();
    amm.direct(lp("lp-add", "1800", "2200", "5000"));
    assert.ok(Math.abs(amm.equity() - 5000) < 1e-6);
    market.setMid(1500);
    const L = amm.positions()[0].size;
    const u = lpUnit(1500, 1800, 2200);
    assert.equal(u.y, 0);
    assert.ok(Math.abs(amm.equity() - L * u.x * 1500) < 1e-6);
  });

  it("LP earns fees only in range, and add then remove returns the deposit plus fees", () => {
    const { amm, market, ledger } = setup();
    amm.direct(lp("lp-add", "1800", "2200", "5000"));
    amm.accrue(86_400_000);
    const inRange = amm.equity() - 5000;
    assert.ok(inRange > 0);
    assert.ok(Math.abs(ledger.lpFeesUsd - inRange) < 1e-9 && ledger.lvrUsd > 0);
    market.setMid(2500);
    const v = amm.equity();
    amm.accrue(86_400_000);
    assert.equal(amm.equity(), v);
    market.setMid(2000);
    amm.direct(lp("lp-remove", "1800", "2200", "999999"));
    assert.ok(Math.abs(ledger.cash - (100_000 + inRange)) < 1e-6);
    assert.equal(amm.positions().length, 0);
  });

  it("LVR is sigma^2/8 at full range and larger for a concentrated range", () => {
    assert.ok(Math.abs(lvrRate(0.6, 2000, 1e-9, 1e15) - 0.6 ** 2 / 8) < 1e-4);
    assert.ok(lvrRate(0.6, 2000, 1800, 2200) > lvrRate(0.6, 2000, 1000, 4000));
    assert.equal(lvrRate(0.6, 2500, 1800, 2200), 0);
  });

  it("no swap reduces risk, as live: selling WETH off-oracle is refused like buying it", async () => {
    const dep = setup({ scenarios: schedule([{ id: "depeg", at: T0 }], T0, T0 + 86_400_000, 3_600_000) });
    dep.ledger.addToken("WETH", 1, 2000);
    assert.equal(dep.amm.adapter.riskReducing(swap("WETH", "USDC", "1")), false);
    dep.clock.advanceTo(T0 + 4 * 3_600_000);
    assert.match((await dep.amm.adapter.risk(swap("WETH", "USDC", "1"), dep.ctx)).detail, /from the oracle/);
  });

  it("once the depeg is over, the pool-vs-oracle check lets new risk through again", async () => {
    const [d] = schedule([{ id: "depeg", at: T0 }], T0, T0 + 10 * 86_400_000, 3_600_000);
    const dep = setup({ scenarios: [d] });
    dep.clock.advanceTo(d.end + 3_600_000);
    assert.equal((await dep.amm.adapter.risk(swap("USDC", "WETH", "100"), dep.ctx)).pass, true);
  });

  it("gates: pair allowlist, per-trade cap, depeg deviation and stale oracle fail closed", async () => {
    const { amm, ctx } = setup();
    assert.equal((await amm.adapter.policy(swap("USDC", "WBTC", "10"), ctx)).pass, false);
    assert.match((await amm.adapter.policy(swap("USDC", "WETH", "6000"), ctx)).detail, /cap/);
    const at = T0;
    const dep = setup({ scenarios: schedule([{ id: "depeg", at }], T0, T0 + 86_400_000, 3_600_000) });
    dep.clock.advanceTo(T0 + 4 * 3_600_000);
    assert.match((await dep.amm.adapter.risk(swap("USDC", "WETH", "100"), dep.ctx)).detail, /from the oracle/);
    const s = setup();
    s.market.freezeOracle();
    await assert.rejects(s.amm.adapter.risk(swap("USDC", "WETH", "100"), s.ctx), /stale/);
  });

  it("pins the destination as live: a swap with any recipient is refused at policy", async () => {
    const { amm, ctx } = setup();
    const r = await amm.adapter.policy({ ...swap("USDC", "WETH", "100"), recipient: "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0" }, ctx);
    assert.equal(r.pass, false);
    assert.match(r.detail, /recipient/);
  });
});
