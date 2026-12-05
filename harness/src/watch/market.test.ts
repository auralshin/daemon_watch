import { it } from "node:test";
import assert from "node:assert/strict";
import { hyperliquidMarket } from "./market.ts";

it("reads Hyperliquid mids and hourly funding for watch triggers, and fails on a market it does not list", async () => {
  const f = (async (_url: string, init: { body: string }) => {
    const { type } = JSON.parse(init.body) as { type: string };
    const body = type === "allMids" ? { ETH: "1650.5" } : [{ universe: [{ name: "ETH", szDecimals: 4, maxLeverage: 25 }] }, [{ markPx: "1650", oraclePx: "1650", midPx: "1650.5", funding: "0.0000125" }]];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const m = hyperliquidMarket("mainnet", f);
  assert.equal(await m.price!("ETH"), 1650.5);
  assert.equal(await m.funding!("ETH"), 0.0000125);
  await assert.rejects(m.price!("DOGE"), /no Hyperliquid mid price for DOGE/);
});
