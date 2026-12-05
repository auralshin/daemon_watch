// Watch mode's market reader: Hyperliquid's public info API, read-only, for the price and funding triggers.
import { createInfoClient } from "../venues/hyperliquid/info.ts";
import type { MarketReader } from "./watch.ts";

/** A watch run gets this long before it is stopped, so a tick never waits on a hung model. */
export const WATCH_RUN_MS = 5 * 60_000;

/** Mid prices, and funding as Hyperliquid quotes it: an hourly fraction. */
export function hyperliquidMarket(network: "mainnet" | "testnet", f?: typeof fetch): MarketReader {
  const info = createInfoClient({ network, fetch: f });
  return {
    async price(symbol) {
      const mids = await info.allMids();
      const px = Object.hasOwn(mids, symbol) ? mids[symbol] : 0;
      if (!(px > 0)) throw new Error(`no Hyperliquid mid price for ${symbol}`);
      return px;
    },
    funding: async (market) => (await info.marketCtx(market)).funding,
  };
}
