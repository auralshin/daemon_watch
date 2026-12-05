import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isolatedLiqDistancePct, perpVenue, type PerpAccount } from "../index.ts";
import { fakePerp } from "../testing/fakes.ts";
import { loadMandate, type PerpLimits } from "../../core/mandate.ts";
import { wallClock, type ActorContext, type PerpAction, type PerpOrderAction } from "../../core/types.ts";

const { mandate, hash } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const LIMITS: PerpLimits = { markets: ["ETH"], max_leverage: 3, max_notional_usd: 10_000, price_band_bps: 50, max_slippage_bps: 30, min_liquidation_distance_pct: 15, max_open_orders: 2, max_book_depth_share: 0.1 };
const ctxWith = (block: PerpLimits | null = LIMITS): ActorContext => ({ actor: "t", env: "sim", clock: wallClock, mandate: { ...mandate, venues: block ? { "fake-perp": block } : {} }, mandateHash: hash });
const ctx = ctxWith();

function setup(account?: PerpAccount) {
  const f = fakePerp(account ? { account } : {});
  const a = perpVenue({ id: "fake-perp", label: "Fake perp", env: "sim", clock: wallClock, settings: {}, secrets: { get: () => undefined } }, f.connector);
  return { f, a };
}
const order = (side: "buy" | "sell", size: string, extra: Partial<PerpOrderAction> = {}): PerpAction => ({ venue: "fake-perp", type: "order", market: "ETH", side, size, orderType: "ioc", ...extra });
const cancel: PerpAction = { venue: "fake-perp", type: "cancel", market: "SOL", cloid: `0x${"ab".repeat(16)}` };
const account = (over: Partial<PerpAccount> = {}): PerpAccount => ({ equityUsd: 10_000, availableUsd: 10_000, positions: [], openOrders: [], leverage: { ETH: 1 }, ...over });
const detail = async (p: Promise<{ detail: string }>) => (await p).detail;

describe("perp kit: policy", () => {
  const { a } = setup();
  it("takes the mandate's markets, keeps cancels open for any market, and caps leverage", async () => {
    assert.equal((await a.policy(order("buy", "0.1"), ctx)).pass, true);
    assert.match(await detail(a.policy({ ...order("buy", "0.1"), market: "BTC" }, ctx)), /not an allowed market/);
    assert.equal((await a.policy(cancel, ctx)).pass, true);
    assert.match(await detail(a.policy({ venue: "fake-perp", type: "leverage", market: "ETH", leverage: 5 }, ctx)), /above the mandate cap/);
    assert.match(await detail(a.policy(order("buy", "0.1"), ctxWith(null))), /not in the mandate/);
  });
});

describe("perp kit: risk", () => {
  it("fails closed without market data, and needs none for a cancel", async () => {
    const { a, f } = setup();
    f.state.faults.data = true;
    await assert.rejects(a.risk(order("buy", "0.1"), ctx), /unavailable/);
    assert.equal((await a.risk(cancel, ctx)).pass, true);
    const nob = setup();
    nob.f.state.markets.ETH = { ...nob.f.state.markets.ETH, oraclePx: 0 };
    await assert.rejects(nob.a.risk(order("buy", "0.1"), ctx), /oracle price is unavailable/);
  });
  it("fails closed on non-finite account, position, order or book numbers, in risk and in the snapshot", async () => {
    const pos = { market: "ETH", size: 0.5, entryPx: 3000, leverage: 2 };
    const bad: [Partial<PerpAccount>, RegExp][] = [
      [{ equityUsd: Number.NaN }, /account equity/],
      [{ positions: [{ ...pos, size: Number.NaN }] }, /ETH position size/],
      [{ positions: [{ ...pos, entryPx: Number.NaN }] }, /ETH entry price/],
      [{ positions: [{ ...pos, leverage: 0 }] }, /ETH position leverage/],
      [{ positions: [{ ...pos, liquidationPx: Number.NaN }] }, /ETH liquidation price/],
      [{ openOrders: [{ market: "ETH", side: "buy", size: Number.POSITIVE_INFINITY }] }, /ETH open order size/],
    ];
    for (const [over, re] of bad) {
      const { a } = setup(account(over));
      await assert.rejects(a.risk(order("buy", "0.1"), ctx), re);
      assert.match((await a.snapshot()).error ?? "", re);
    }
    const flat = setup(account({ positions: [{ market: "ETH", size: 0, entryPx: 0, leverage: 0 }] }));
    assert.equal((await flat.a.risk(order("buy", "0.1"), ctx)).pass, true, "a flat row needs no entry price");
    const book = setup();
    book.f.state.markets.ETH = { ...book.f.state.markets.ETH, book: { bids: [{ px: 2999.9, sz: Number.NaN }], asks: [{ px: Number.NaN, sz: 5 }] } };
    await assert.rejects(book.a.risk(order("buy", "0.1"), ctx), /book (price|size) is unavailable/);
  });
  it("fails closed when the venue reports no leverage for the market", async () => {
    await assert.rejects(setup(account({ leverage: {} })).a.risk(order("buy", "0.1"), ctx), /ETH leverage is unavailable/);
    assert.equal((await setup(account({ leverage: {}, positions: [{ market: "ETH", size: 0.1, entryPx: 3000, leverage: 2 }] })).a.risk(order("buy", "0.1"), ctx)).pass, true, "the position's leverage counts");
  });
  it("rejects a delisted market", async () => {
    const { a, f } = setup();
    f.state.markets.ETH = { ...f.state.markets.ETH, delisted: true };
    assert.match(await detail(a.risk(order("buy", "0.1"), ctx)), /delisted/);
  });
  it("holds prices inside the oracle band and taking prices inside the slippage cap", async () => {
    const { a } = setup();
    assert.match(await detail(a.risk(order("buy", "0.1", { orderType: "limit", price: "2980" }), ctx)), /bps from oracle/);
    assert.equal((await a.risk(order("buy", "0.1", { orderType: "limit", price: "2995" }), ctx)).pass, true, "resting inside the band");
    assert.match(await detail(a.risk(order("buy", "0.1", { orderType: "limit", price: "3012" }), ctx)), /slippage cap/);
    assert.equal((await a.risk(order("buy", "0.1", { orderType: "limit", price: "3008" }), ctx)).pass, true);
    assert.match(await detail(a.risk(order("buy", "0.1", { orderType: "alo", price: "3001" }), ctx)), /would cross/);
    assert.match(await detail(a.risk(order("buy", "0.1", { orderType: "limit" }), ctx)), /need a price/);
  });
  it("caps resting orders", async () => {
    const full = setup(account({ openOrders: [{ market: "ETH", side: "sell", size: 0.1 }, { market: "ETH", side: "sell", size: 0.1 }] }));
    assert.match(await detail(full.a.risk(order("buy", "0.1", { orderType: "limit", price: "2995" }), ctx)), /open orders, cap 2/);
    assert.equal((await full.a.risk(order("buy", "0.1"), ctx)).pass, true, "an IOC never rests");
  });
  it("lets reduce-only through only when it reduces", async () => {
    assert.match(await detail(setup().a.risk(order("sell", "0.1", { reduceOnly: true }), ctx)), /would not reduce/);
    const long = setup(account({ positions: [{ market: "ETH", size: 0.5, entryPx: 3000, leverage: 2 }] }));
    const r = await long.a.risk(order("sell", "1", { reduceOnly: true }), ctx);
    assert.equal(r.pass, true);
    assert.ok(Math.abs(r.usdNotional! - 0.5 * 2991) < 1e-6, "counted up to the position");
  });
  it("caps the set leverage, the order notional and the visible-depth share", async () => {
    assert.match(await detail(setup(account({ leverage: { ETH: 5 } })).a.risk(order("buy", "0.1"), ctx)), /leverage 5x is above the cap 3x/);
    const deep = setup();
    deep.f.state.markets.ETH = { ...deep.f.state.markets.ETH, book: { bids: [{ px: 2999.9, sz: 100 }], asks: [{ px: 3000.1, sz: 100 }] } };
    assert.match(await detail(deep.a.risk(order("buy", "4"), ctx)), /above the cap \$10000/);
    assert.match(await detail(setup().a.risk(order("buy", "2"), ctx)), /over 10% of the 15 ETH visible/);
    assert.equal((await setup().a.risk(order("buy", "1.5"), ctx)).pass, true);
  });
  it("checks a resting order's depth share on its own side of the book, a taking order's on the other", async () => {
    const lopsided = { bids: [{ px: 2999.9, sz: 0.5 }], asks: [{ px: 3000.1, sz: 100 }] };
    const { a, f } = setup();
    f.state.markets.ETH = { ...f.state.markets.ETH, book: lopsided };
    assert.match(await detail(a.risk(order("buy", "0.1", { orderType: "alo", price: "2999" }), ctx)), /over 10% of the 0.5 ETH visible on the bid side/);
    assert.match(await detail(a.risk(order("buy", "0.1", { orderType: "limit", price: "2999" }), ctx)), /on the bid side/, "a limit that does not cross rests too");
    assert.equal((await a.risk(order("sell", "0.1", { orderType: "alo", price: "3001" }), ctx)).pass, true, "deep ask side");
    assert.equal((await a.risk(order("buy", "0.1"), ctx)).pass, true, "an IOC buy takes from the deep ask side");
    assert.match(await detail(a.risk(order("sell", "0.1"), ctx)), /on the bid side/, "an IOC sell takes from the thin bid side");
  });
  it("projects the position with resting orders, and checks margin", async () => {
    const stacked = setup(account({ positions: [{ market: "ETH", size: 3, entryPx: 3000, leverage: 1 }], openOrders: [{ market: "ETH", side: "buy", size: 0.4 }] }));
    assert.match(await detail(stacked.a.risk(order("buy", "0.1"), ctx)), /position would be .* with resting orders/);
    assert.match(await detail(setup(account({ availableUsd: 100 })).a.risk(order("buy", "0.1"), ctx)), /needs \$300\.90 margin/);
  });
  it("keeps the projected liquidation far enough from mark", async () => {
    const c = ctxWith({ ...LIMITS, max_leverage: 20, min_liquidation_distance_pct: 15 });
    // 10x isolated with maintenance at 2 x 25x: liquidation about 8% away (7.9% from the protected IOC price).
    assert.match(await detail(setup(account({ leverage: { ETH: 10 } })).a.risk(order("buy", "0.1"), c)), /liquidation would be 7\.9% from mark/);
    assert.equal((await setup(account({ leverage: { ETH: 3 } })).a.risk(order("buy", "0.1"), c)).pass, true);
    assert.ok(Math.abs(isolatedLiqDistancePct(1, 3000, 3, 3000, 50) - 32.66) < 0.05);
  });
  it("checks a leverage change against the venue cap and the liquidation distance", async () => {
    const lev = (n: number): PerpAction => ({ venue: "fake-perp", type: "leverage", market: "ETH", leverage: n });
    const c = ctxWith({ ...LIMITS, max_leverage: 50 });
    assert.match(await detail(setup().a.risk(lev(30), c)), /above the ETH cap 25x/);
    const pos = setup(account({ positions: [{ market: "ETH", size: 1, entryPx: 3000, leverage: 2 }] }));
    assert.match(await detail(pos.a.risk(lev(10), c)), /liquidation would be/);
    assert.equal((await pos.a.risk(lev(3), c)).pass, true);
  });
});

describe("perp kit: risk-reducing and snapshot", () => {
  it("counts cancels and reduce-only orders as risk-reducing, nothing else", () => {
    const { a } = setup();
    assert.equal(a.riskReducing(cancel), true);
    assert.equal(a.riskReducing(order("sell", "1", { reduceOnly: true })), true);
    assert.equal(a.riskReducing(order("sell", "1")), false);
  });
  it("reports positions at mark, leverage and liquidation distance", async () => {
    const { a, f } = setup(account({ positions: [{ market: "ETH", size: -1, entryPx: 3000, leverage: 2, liquidationPx: 4500 }] }));
    const s = await a.snapshot();
    assert.deepEqual(s.positions.map((p) => [p.label, p.usd]), [["ETH-PERP short", -3000]]);
    assert.equal(s.leverage, 0.3);
    assert.equal(s.liquidationDistancePct, 50);
    f.state.faults.data = true;
    assert.match((await a.snapshot()).error ?? "", /unavailable/);
  });
});
