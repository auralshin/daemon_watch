import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { liquidationDistancePct } from "../../core/perp-math.ts";
import { FEES, createPaperAccount, positionLiqDistancePct, positionLiqPx, walkBook } from "./paper.ts";
import type { Book, MarketCtx } from "./info.ts";

const H = 3_600_000;
const T0 = Date.parse("2026-12-05T00:00:00Z");
const book = (over: Partial<Book> = {}): Book => ({
  coin: "ETH",
  time: T0,
  bids: [{ px: 2999.9, sz: 5 }, { px: 2999.5, sz: 10 }, { px: 2998, sz: 20 }],
  asks: [{ px: 3000.1, sz: 5 }, { px: 3000.5, sz: 10 }, { px: 3002, sz: 20 }],
  ...over,
});
const ctx = (over: Partial<MarketCtx> = {}): Record<string, MarketCtx> => ({ ETH: { markPx: 3000, oraclePx: 3000, midPx: 3000, funding: 0.0000125, ...over } });
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

let n = 0;
const order = (over: Record<string, unknown> = {}) => ({
  cloid: `0x${(++n).toString(16).padStart(32, "0")}`,
  market: "ETH",
  side: "buy" as "buy" | "sell",
  size: 1,
  px: 3001,
  tif: "Ioc" as "Ioc" | "Gtc" | "Alo",
  reduceOnly: false,
  leverage: 3,
  maxLeverage: 25,
  book: book(),
  t: T0,
  ...over,
});

describe("book walk", () => {
  it("takes level by level up to the limit", () => {
    const w = walkBook(book().asks, "buy", 8, 3001);
    assert.equal(w.filled, 8);
    near(w.avgPx, (5 * 3000.1 + 3 * 3000.5) / 8);
    assert.equal(walkBook(book().asks, "buy", 100, 3001).filled, 15);
    assert.equal(walkBook(book().bids, "sell", 1, 3000).filled, 0);
  });
});

describe("paper fills", () => {
  it("IOC walks the book, pays the taker fee and posts isolated margin", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    const r = acct.placeOrder(order({ size: 8 }));
    const avg = (5 * 3000.1 + 3 * 3000.5) / 8;
    assert.equal(r.status, "filled");
    near(r.avgPx!, avg);
    near(r.feeUsd, 8 * avg * FEES.taker);
    const p = acct.position("ETH")!;
    assert.equal(p.size, 8);
    near(p.margin, (8 * avg) / 3);
    near(acct.cash(), 100_000 - (8 * avg) / 3 - r.feeUsd);
  });

  it("IOC with nothing inside its limit is rejected and changes nothing", () => {
    const acct = createPaperAccount({ equityUsd: 10_000, startedAt: T0 });
    const r = acct.placeOrder(order({ px: 3000 }));
    assert.equal(r.status, "rejected");
    assert.equal(acct.positions().length, 0);
    assert.equal(acct.cash(), 10_000);
  });

  it("rejects an order the free collateral cannot margin", () => {
    const acct = createPaperAccount({ equityUsd: 500, startedAt: T0 });
    assert.match(acct.placeOrder(order({ size: 1, leverage: 1 })).error ?? "", /Insufficient margin/);
  });

  it("a marketable GTC takes what the book has inside its limit and rests the rest", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    const r = acct.placeOrder(order({ tif: "Gtc", size: 20, px: 3000.5 }));
    assert.equal(r.status, "resting");
    assert.equal(r.filledSz, 15);
    assert.equal(r.restingSz, 5);
    assert.equal(acct.orders()[0].size, 5);
  });

  it("ALO rejects when it would cross, otherwise rests and fills as maker once the market trades through", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    assert.equal(acct.placeOrder(order({ tif: "Alo", px: 3000.1 })).status, "rejected");
    const o = order({ tif: "Alo", px: 2995, size: 2 });
    assert.equal(acct.placeOrder(o).status, "resting");
    acct.sync({ t: T0 + 1000, ctxs: ctx(), books: { ETH: book() } });
    assert.equal(acct.orders().length, 1, "untouched while the ask is above the bid");
    acct.sync({ t: T0 + 2000, ctxs: ctx({ markPx: 2994 }), books: { ETH: book({ bids: [{ px: 2993, sz: 5 }], asks: [{ px: 2994.5, sz: 5 }] }) } });
    assert.equal(acct.orders().length, 0);
    const r = acct.result(o.cloid)!;
    assert.equal(r.status, "filled");
    assert.equal(r.avgPx, 2995);
    near(r.feeUsd, 2 * 2995 * FEES.maker);
    assert.equal(acct.position("ETH")!.size, 2);
  });

  it("reduce-only never opens or flips a position", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    assert.match(acct.placeOrder(order({ side: "sell", px: 2999, reduceOnly: true })).error ?? "", /Reduce only/);
    acct.placeOrder(order({ size: 2 }));
    const r = acct.placeOrder(order({ side: "sell", size: 5, px: 2999, reduceOnly: true }));
    assert.equal(r.filledSz, 2);
    assert.equal(acct.positions().length, 0);
  });

  it("an opposite fill larger than the position flips it and realizes PnL", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    acct.placeOrder(order({ size: 1 })); // long 1 at 3000.1
    acct.placeOrder(order({ side: "sell", size: 3, px: 2999 })); // 3 at 2999.9
    const p = acct.position("ETH")!;
    near(p.size, -2);
    near(p.entryPx, 2999.9);
    near(acct.equity(), 100_000 - 0.2 - 3000.1 * FEES.taker - 3 * 2999.9 * FEES.taker, 1e-6);
  });

  it("is idempotent per cloid", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    const o = order();
    acct.placeOrder(o);
    acct.placeOrder(o);
    assert.equal(acct.position("ETH")!.size, 1);
  });

  it("settles funding once per hour boundary crossed, at the live rate", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 + 10 });
    acct.placeOrder(order());
    acct.sync({ t: T0 + H - 1, ctxs: ctx({ funding: 0.0001 }), books: {} });
    assert.equal(acct.position("ETH")!.fundingUsd, 0);
    acct.sync({ t: T0 + 2 * H + 5, ctxs: ctx({ funding: 0.0001 }), books: {} });
    near(acct.position("ETH")!.fundingUsd, -2 * 3000 * 0.0001);
    acct.sync({ t: T0 + 2 * H + 50, ctxs: ctx({ funding: 0.0001 }), books: {} });
    near(acct.position("ETH")!.fundingUsd, -0.6, 1e-9);
  });

  it("liquidates an isolated position at mark when equity falls to maintenance margin", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    acct.placeOrder(order({ book: book({ asks: [{ px: 3000, sz: 5 }] }) })); // long 1 at 3000, 3x, margin 1000
    const p = acct.position("ETH")!;
    near(positionLiqPx(p, 3000), (3000 - 1000) / (1 - 1 / 50)); // closed form for a long
    const cashBefore = acct.cash();
    acct.sync({ t: T0 + 1, ctxs: ctx({ markPx: 2041 }), books: {} });
    assert.equal(acct.positions().length, 1, "just above the liquidation price");
    acct.sync({ t: T0 + 2, ctxs: ctx({ markPx: 2000 }), books: {} });
    assert.equal(acct.positions().length, 0);
    assert.equal(acct.cash(), cashBefore, "isolated loss is capped at the posted margin");
    assert.equal(acct.fills().at(-1)?.liquidation, true);
  });

  it("changing leverage moves margin between the position and free collateral", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    acct.placeOrder(order({ leverage: 1, book: book({ asks: [{ px: 3000, sz: 5 }] }) }));
    const before = acct.cash();
    acct.setLeverage("ETH", 3);
    near(acct.position("ETH")!.margin, 1000);
    near(acct.cash(), before + 2000);
  });

  it("refuses a leverage raise that would release margin a losing position needs", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    acct.placeOrder(order({ size: 2, leverage: 1, book: book({ asks: [{ px: 3000, sz: 5 }] }) }));
    acct.sync({ t: T0 + 1, ctxs: ctx({ markPx: 1500 }), books: {} });
    const before = acct.equity();
    assert.throws(() => acct.setLeverage("ETH", 3), /Insufficient margin/);
    acct.sync({ t: T0 + 2, ctxs: ctx({ markPx: 1500 }), books: {} });
    assert.ok(acct.equity() <= before + 1e-9, `equity rose from ${before} to ${acct.equity()}`);
  });

  it("the dead man's switch cancels resting orders once its time passes", () => {
    const acct = createPaperAccount({ equityUsd: 100_000, startedAt: T0 });
    acct.placeOrder(order({ tif: "Alo", px: 2990 }));
    acct.scheduleCancel(T0 + 10_000);
    acct.sync({ t: T0 + 9_999, ctxs: ctx(), books: {} });
    assert.equal(acct.orders().length, 1);
    acct.sync({ t: T0 + 10_000, ctxs: ctx(), books: {} });
    assert.equal(acct.orders().length, 0);
  });
});

describe("liquidation distance", () => {
  it("is 0 once the liquidation price is at or past mark for the position's side", () => {
    assert.equal(liquidationDistancePct(1000, 1361, 1), 0);
    assert.equal(liquidationDistancePct(1000, 900, -1), 0);
    assert.equal(liquidationDistancePct(1000, -5, -1), 0, "a short far past liquidation is not unreachable");
    near(liquidationDistancePct(1000, 900, 1), 10);
    near(liquidationDistancePct(1000, 1100, -1), 10);
    assert.equal(liquidationDistancePct(1000, 0, 1), Number.POSITIVE_INFINITY);
    const underwater = { market: "ETH", size: 2, entryPx: 3000, margin: 2000, leverage: 3, maxLeverage: 25, fundingUsd: 0 };
    assert.equal(positionLiqDistancePct(underwater, 1000), 0);
  });
  it("puts a 1x long's liquidation at 0 (unreachable), not at float noise 100% away", () => {
    for (const [entryPx, markPx] of [[1650.3, 1650], [64000.5, 64001], [3000.1, 3000]]) {
      const p = { market: "ETH", size: 0.0121, entryPx, margin: 0.0121 * entryPx, leverage: 1, maxLeverage: 25, fundingUsd: 0 };
      assert.equal(positionLiqPx(p, markPx), 0, `entry ${entryPx} mark ${markPx}`);
      assert.equal(positionLiqDistancePct(p, markPx), Number.POSITIVE_INFINITY);
    }
  });
});
