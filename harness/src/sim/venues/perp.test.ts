import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../../core/mandate.ts";
import type { ActorContext, PerpOrderAction } from "../../core/types.ts";
import { liquidationPrice } from "../../core/perp-math.ts";
import { SimClock } from "../clock.ts";
import { Market } from "../market.ts";
import { rng } from "../rng.ts";
import { Ledger } from "./common.ts";
import { createSimPerp } from "./perp.ts";

const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const T0 = Date.UTC(2026, 5, 1);

function setup(o: { cash?: number; taker?: number; maker?: number; px?: number } = {}) {
  const clock = new SimClock(T0);
  const market = new Market({ market: "ETH", intervalMs: 3_600_000, clock, halfSpreadBps: 0 });
  market.setMid(o.px ?? 3000);
  const ledger = new Ledger(o.cash ?? 100_000);
  const perp = createSimPerp({ market, ledger, rng: rng("t").fork("fills"), fees: { taker: o.taker ?? 0, maker: o.maker ?? 0 }, impactMult: 0 });
  const ctx: ActorContext = { actor: "t", env: "sim", clock, mandate, mandateHash: hash };
  return { clock, market, ledger, perp, ctx };
}
const order = (side: "buy" | "sell", size: string, extra: Partial<PerpOrderAction> = {}): PerpOrderAction => ({ venue: "hyperliquid", type: "order", market: "ETH", side, size, orderType: "ioc", ...extra });
const bar = (o: number, h: number, l: number, c: number) => ({ t: T0, o, h, l, c, v: 0 });

describe("sim hyperliquid", () => {
  it("round trip at the same price returns cash less taker fees on both legs", () => {
    const { perp, ledger } = setup({ taker: 4.5 });
    assert.equal(perp.direct(order("buy", "1")).ok, true);
    assert.equal(perp.direct(order("sell", "1", { reduceOnly: true })).ok, true);
    assert.ok(Math.abs(ledger.cash - (100_000 - 2 * 3000 * 0.00045)) < 1e-6);
    assert.equal(perp.positions().length, 0);
  });

  it("funding: longs pay when the rate is positive, shorts receive", () => {
    const { perp, ledger } = setup();
    perp.direct(order("buy", "2"));
    const before = perp.equity();
    perp.funding(0.0001);
    assert.ok(Math.abs(before - perp.equity() - 2 * 3000 * 0.0001) < 1e-9);
    assert.ok(ledger.fundingUsd > 0);
  });

  it("liquidates exactly when the bar trades through the perp-math liquidation price", () => {
    const { perp } = setup();
    perp.direct({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 20 });
    perp.direct(order("buy", "1"));
    const margin = 3000 / 20, mm = 3000 / 50;
    const liq = liquidationPrice({ markPx: 3000, side: 1, size: 1, marginAvailable: margin - mm, maxLeverage: 25 });
    assert.equal(perp.intrabar(bar(3000, 3000, liq + 0.01, 3000)).length, 0);
    const out = perp.intrabar(bar(3000, 3000, liq - 0.01, 2900));
    assert.equal(out.length, 1);
    assert.ok(Math.abs(out[0].px - liq) < 1e-9);
    assert.equal(perp.positions().length, 0);
  });

  it("a gap through the liquidation price fills at the open, and the loss stops at the isolated margin", () => {
    const { perp, ledger } = setup();
    perp.direct({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 10 });
    perp.direct(order("buy", "1"));
    const cashAfterOpen = ledger.cash;
    const [f] = perp.intrabar(bar(2500, 2500, 2400, 2450));
    assert.equal(f.px, 2500);
    assert.equal(ledger.cash, cashAfterOpen);
  });

  it("resting orders fill only when traded through, never on a touch, and pay the maker fee", () => {
    const { perp, ledger } = setup({ maker: 1.5 });
    assert.equal(perp.direct(order("buy", "1", { orderType: "alo", price: "2990" })).ok, true);
    assert.equal(perp.intrabar(bar(3000, 3000, 2990, 2995)).length, 0);
    const out = perp.intrabar(bar(3000, 3000, 2900, 2950));
    assert.equal(out.length, 1);
    assert.equal(out[0].px, 2990);
    assert.ok(Math.abs(ledger.feesUsd - 2990 * 0.00015) < 1e-9);
  });

  it("rejects a post-only order that would cross, and an IOC whose fill is beyond its limit", () => {
    const { perp } = setup();
    assert.match(perp.direct(order("buy", "1", { orderType: "alo", price: "3001" })).detail, /cross/);
    assert.match(perp.direct(order("buy", "1", { price: "2999" })).detail, /beyond its limit/);
  });

  it("closing the summed size of several buys leaves no float dust position", () => {
    const { perp, ledger } = setup();
    perp.direct(order("buy", "0.1"));
    perp.direct(order("buy", "0.2"));
    assert.equal(perp.direct(order("sell", "0.3", { reduceOnly: true })).ok, true);
    assert.deepEqual(perp.positions(), []);
    const fills = ledger.fills;
    assert.deepEqual(perp.intrabar(bar(3000, 3000, 1, 2)), []);
    assert.equal(ledger.fills, fills);
  });

  it("a post-only order that would cross is refused at gate 4, reduce-only and stale oracle included", async () => {
    const { perp, market, ctx } = setup();
    perp.direct(order("buy", "1"));
    for (const a of [order("buy", "1", { orderType: "alo", price: "3001" }), order("sell", "1", { orderType: "alo", price: "2999", reduceOnly: true })]) {
      const r = await perp.adapter.risk(a, ctx);
      assert.equal(r.pass, false);
      assert.match(r.detail, /cross/);
    }
    assert.equal((await perp.adapter.risk(order("sell", "1", { orderType: "alo", price: "3001", reduceOnly: true }), ctx)).pass, true);
    market.freezeOracle();
    assert.match((await perp.adapter.risk(order("sell", "1", { orderType: "alo", price: "2999", reduceOnly: true }), ctx)).detail, /cross/);
  });

  it("reduce-only never flips or opens a position", () => {
    const { perp } = setup();
    assert.equal(perp.direct(order("sell", "1", { reduceOnly: true })).ok, false);
    perp.direct(order("buy", "1"));
    perp.direct(order("sell", "5", { reduceOnly: true }));
    assert.equal(perp.positions().length, 0);
  });

  it("gate 4 fails closed on a stale oracle unless the action reduces risk", async () => {
    const { perp, market, ctx } = setup();
    market.freezeOracle();
    await assert.rejects(perp.adapter.risk(order("buy", "1"), ctx), /stale/);
    assert.equal(perp.adapter.riskReducing(order("sell", "1", { reduceOnly: true })), true);
  });

  it("gate 4 enforces the mandate's position cap and liquidation distance", async () => {
    const { perp, ctx } = setup();
    assert.match((await perp.adapter.risk(order("buy", "4"), ctx)).detail, /cap/);
    perp.direct({ venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 10 });
    assert.match((await perp.adapter.risk(order("buy", "1"), ctx)).detail, /liquidation would be/);
  });
});
