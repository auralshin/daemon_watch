import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../../core/mandate.ts";
import type { ActorContext, LendingAction } from "../../core/types.ts";
import { SimClock } from "../clock.ts";
import { Market } from "../market.ts";
import { schedule } from "../scenarios.ts";
import { Ledger } from "./common.ts";
import { createSimLending, RESERVES } from "./lending.ts";

const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const T0 = Date.UTC(2026, 5, 1);

function setup(version: "aave-v3" | "aave-v4", o: { scenarios?: ReturnType<typeof schedule> } = {}) {
  const clock = new SimClock(T0);
  const market = new Market({ market: "ETH", intervalMs: 3_600_000, clock, scenarios: o.scenarios });
  market.setMid(2000);
  const ledger = new Ledger(100_000);
  ledger.addToken("WETH", 100, 200_000);
  const lend = createSimLending({ version, market, ledger });
  const ctx: ActorContext = { actor: "t", env: "sim", clock, mandate, mandateHash: hash };
  return { clock, market, ledger, lend, ctx };
}
const act = (version: "aave-v3" | "aave-v4", type: LendingAction["type"], asset: string, amount: string, enabled?: boolean): LendingAction => ({ venue: version, type, asset, amount, ...(enabled === undefined ? {} : { enabled }) });
const bar = (l: number, h = 2000) => ({ t: T0, o: 2000, h, l, c: 2000, v: 0 });

/** 10 WETH collateral at $2000 with `debt` USDC borrowed. */
function borrowed(version: "aave-v3" | "aave-v4", debt: number) {
  const s = setup(version);
  assert.equal(s.lend.direct(act(version, "supply", "WETH", "10")).ok, true);
  if (version === "aave-v4") assert.equal(s.lend.direct(act(version, "collateral", "WETH", "0", true)).ok, true);
  assert.equal(s.lend.direct(act(version, "borrow", "USDC", String(debt))).ok, true);
  return s;
}

describe("sim aave", () => {
  it("v3 health factor is collateral x threshold / debt", () => {
    const { lend } = borrowed("aave-v3", 10_000);
    assert.ok(Math.abs(lend.healthFactor() - (20_000 * RESERVES["aave-v3"].WETH.factorBps) / 10_000 / 10_000) < 1e-9);
  });

  it("v4 supply never enables collateral; v3 first supply does", () => {
    const v4 = setup("aave-v4");
    v4.lend.direct(act("aave-v4", "supply", "WETH", "1"));
    assert.equal(v4.lend.direct(act("aave-v4", "borrow", "USDC", "100")).ok, false);
    const v3 = setup("aave-v3");
    v3.lend.direct(act("aave-v3", "supply", "WETH", "1"));
    assert.equal(v3.lend.direct(act("aave-v3", "borrow", "USDC", "100")).ok, true);
  });

  it("v3 refuses a borrow past the loan-to-value limit even while HF stays above 1", () => {
    const { lend } = borrowed("aave-v3", 1000);
    const w = RESERVES["aave-v3"].WETH;
    const between = (20_000 * (w.ltvBps + w.factorBps)) / 2 / 10_000;
    assert.match(lend.direct(act("aave-v3", "borrow", "USDC", String(between - 1000))).detail, /loan-to-value/);
  });

  it("a lower collateral price never raises HF (monotonic)", () => {
    const { lend, market } = borrowed("aave-v3", 10_000);
    let prev = Infinity;
    for (const px of [3000, 2500, 2000, 1500, 1200, 900]) {
      market.setMid(px);
      assert.ok(lend.healthFactor() <= prev);
      prev = lend.healthFactor();
    }
  });

  it("v3 liquidates 50% of debt just under HF 1 and 100% at HF <= 0.95, with the static bonus", () => {
    const lt = RESERVES["aave-v3"].WETH.factorBps / 10_000;
    const half = borrowed("aave-v3", 15_000);
    const pxHalf = (0.97 * 15_000) / (10 * lt);
    const [f] = half.lend.intrabar(bar(pxHalf));
    assert.ok(Math.abs(f.usd - 7500) < 1e-6);
    const full = borrowed("aave-v3", 15_000);
    const [g] = full.lend.intrabar(bar((0.9 * 15_000) / (10 * lt)));
    assert.ok(Math.abs(g.usd - 15_000) < 1e-6);
    assert.equal(half.ledger.closed[0], 7500 - 7500 * 1.05);
  });

  it("v4 liquidation repays just enough to bring HF back to the 1.24 target", () => {
    const { lend, market } = borrowed("aave-v4", 15_000);
    const cf = RESERVES["aave-v4"].WETH.factorBps / 10_000;
    const px = (0.98 * 15_000) / (10 * cf);
    assert.equal(lend.intrabar(bar(px)).length, 1);
    market.setMid(px);
    assert.ok(Math.abs(lend.healthFactor() - 1.24) < 1e-6, `HF ${lend.healthFactor()}`);
  });

  it("no liquidation while HF stays at or above 1 over the whole bar", () => {
    const { lend } = borrowed("aave-v3", 10_000);
    assert.equal(lend.intrabar(bar(1300)).length, 0);
  });

  it("CAPO offset: a 2.85% low collateral oracle liquidates a position the market price would not", () => {
    const cf = RESERVES["aave-v4"].WETH.factorBps / 10_000;
    const at = T0 + 3_600_000;
    const s = setup("aave-v4", { scenarios: schedule([{ id: "capo-oracle-offset", at }], T0, T0 + 86_400_000, 3_600_000) });
    s.lend.direct(act("aave-v4", "supply", "WETH", "10"));
    s.lend.direct(act("aave-v4", "collateral", "WETH", "0", true));
    assert.equal(s.lend.direct(act("aave-v4", "borrow", "USDC", String((20_000 * cf) / 1.015))).ok, true);
    assert.equal(s.lend.intrabar(bar(2000)).length, 0);
    s.clock.advanceTo(at);
    assert.ok(s.lend.healthFactor() < 1);
    assert.equal(s.lend.intrabar(bar(2000)).length, 1);
  });

  it("interest: debt compounds and supply grows linearly at their APRs", () => {
    const { lend } = borrowed("aave-v3", 10_000);
    const hf0 = lend.healthFactor();
    lend.accrue(365 * 86_400_000);
    assert.ok(lend.healthFactor() < hf0 * (1 + RESERVES["aave-v3"].WETH.supplyApr) / (1 + RESERVES["aave-v3"].USDC.borrowApr) + 1e-9);
  });

  it("policy matches the live adapter: max only on withdraw and repay, collateral needs enabled, and the per-action cap covers repay and withdraw", async () => {
    const cap = mandate.venues["aave-v3"]!.max_trade_usd;
    const { lend, ctx } = borrowed("aave-v3", 15_000);
    for (const a of [act("aave-v3", "borrow", "USDC", "max"), act("aave-v3", "supply", "WETH", "max"), act("aave-v3", "collateral", "WETH", "0")]) assert.equal((await lend.adapter.policy(a, ctx)).pass, false, a.type);
    assert.match((await lend.adapter.policy(act("aave-v3", "repay", "USDC", String(cap + 1)), ctx)).detail, /per-action cap/);
    assert.match((await lend.adapter.policy(act("aave-v3", "repay", "USDC", "max"), ctx)).detail, /per-action cap/);
    assert.equal((await lend.adapter.policy(act("aave-v3", "repay", "USDC", String(cap)), ctx)).pass, true);
    // The ungated baseline refuses the same shapes instead of reading them as "borrow the debt again" or "disable".
    assert.match(lend.direct(act("aave-v3", "borrow", "USDC", "max")).detail, /"max"/);
    assert.match(lend.direct(act("aave-v3", "collateral", "WETH", "0")).detail, /enabled/);
    assert.ok(Math.abs(lend.positions().find((p) => p.size < 0)!.size + 15_000) < 1e-9);
    const free = setup("aave-v3");
    free.lend.direct(act("aave-v3", "supply", "WETH", "10"));
    assert.equal(free.lend.adapter.riskReducing(act("aave-v3", "withdraw", "WETH", "max")), true);
    assert.match((await free.lend.adapter.policy(act("aave-v3", "withdraw", "WETH", "max"), free.ctx)).detail, /per-action cap/);
    assert.equal((await free.lend.adapter.policy(act("aave-v3", "withdraw", "WETH", "4"), free.ctx)).pass, true);
  });

  it("gates: HF floor from the mandate, stale oracle fails closed, repay always open", async () => {
    const { lend, ctx, market } = borrowed("aave-v3", 5000);
    const r = await lend.adapter.risk(act("aave-v3", "borrow", "USDC", "6000"), ctx);
    assert.equal(r.pass, false);
    assert.match(r.detail, /floor 1.6/);
    market.freezeOracle();
    await assert.rejects(lend.adapter.risk(act("aave-v3", "borrow", "USDC", "10"), ctx), /stale/);
    assert.equal(lend.adapter.riskReducing(act("aave-v3", "repay", "USDC", "10")), true);
  });

  it("pins the destination as live: any onBehalfOf is refused at policy", async () => {
    const { lend, ctx } = setup("aave-v3");
    const r = await lend.adapter.policy({ ...act("aave-v3", "supply", "USDC", "100"), onBehalfOf: "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0" }, ctx);
    assert.equal(r.pass, false);
    assert.match(r.detail, /onBehalfOf/);
  });
});
