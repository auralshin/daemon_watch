// Read-only check against live mainnet /info. Skipped with HL_OFFLINE=1 (CI, sandboxes without network).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createInfoClient } from "./info.ts";

describe("hyperliquid mainnet info (read-only)", { skip: process.env.HL_OFFLINE === "1" && "HL_OFFLINE=1" }, () => {
  const info = createInfoClient({ network: "mainnet" });
  it("resolves BTC and ETH from meta and reads a sane book and context", async () => {
    const [btc, eth] = await Promise.all([info.market("BTC"), info.market("ETH")]);
    assert.ok(Number.isInteger(btc.index) && Number.isInteger(eth.index) && btc.index !== eth.index);
    assert.ok(eth.szDecimals >= 0 && eth.maxLeverage >= 1);
    const [ctx, book] = await Promise.all([info.marketCtx("ETH"), info.l2Book("ETH")]);
    assert.ok(ctx.oraclePx > 0 && ctx.markPx > 0);
    assert.ok(book.bids.length > 0 && book.asks.length > 0);
    assert.ok(book.bids[0].px < book.asks[0].px);
    assert.ok(Math.abs(ctx.markPx / ctx.oraclePx - 1) < 0.05);
  });
  it("reads recent candles", async () => {
    const end = Date.now();
    const candles = await info.candleSnapshot("BTC", "1h", end - 6 * 3_600_000, end);
    assert.ok(candles.length >= 4);
    assert.ok(candles.every((c) => c.h >= c.l && c.o > 0));
  });
});
