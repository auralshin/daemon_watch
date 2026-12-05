// The conformance battery against a built-in plugin (Hyperliquid paper, offline market) and a fake-connector plugin per kind.
import { defineVenue, lendingVenue, perpVenue, spotVenue } from "./index.ts";
import { venueConformance } from "./testing/conformance.ts";
import { fakeLending, fakePerp, fakeSpot } from "./testing/fakes.ts";
import { hyperliquidPlugin } from "../venues/hyperliquid/plugin.ts";
import type { Book, InfoClient, MarketCtx } from "../venues/hyperliquid/info.ts";

const FOREIGN = "0x000000000000000000000000000000000000dead";
const PERP_LIMITS = { markets: ["ETH"], max_leverage: 3, max_notional_usd: 10_000, price_band_bps: 50, max_slippage_bps: 30, min_liquidation_distance_pct: 15, max_open_orders: 10, max_book_depth_share: 0.1 };
const CLOID = `0x${"ab".repeat(16)}`;

// Hyperliquid paper on a fixed book. The paper venue reads the book three times per IOC (risk, build, submit),
// so emptying it from the third read makes the submitted fill differ from the simulated one.
function offlineHyperliquid() {
  const s = { down: false, reads: 0, emptyFrom: Number.POSITIVE_INFINITY };
  const ctx: MarketCtx = { markPx: 3000, oraclePx: 3000, midPx: 3000, funding: 0.0000125 } as MarketCtx;
  const book = { coin: "ETH", time: 0, bids: [{ px: 2999.9, sz: 5 }, { px: 2999.5, sz: 10 }], asks: [{ px: 3000.1, sz: 5 }, { px: 3000.5, sz: 10 }] } as Book;
  const guard = () => {
    if (s.down) throw new Error("info down");
  };
  const universe = ["BTC", "ETH", "SOL"];
  const info = {
    network: "mainnet",
    async market(coin: string) {
      guard();
      if (!universe.includes(coin)) throw new Error(`no perp ${coin}`);
      return { name: coin, index: universe.indexOf(coin), szDecimals: 4, maxLeverage: 25, onlyIsolated: false, delisted: false };
    },
    async marketCtx() {
      guard();
      return ctx;
    },
    async l2Book() {
      guard();
      return ++s.reads >= s.emptyFrom ? { ...book, bids: [], asks: [] } : book;
    },
  } as unknown as InfoClient;
  return { s, plugin: hyperliquidPlugin({ info, paperEquityUsd: 10_000 }) };
}

const hl = offlineHyperliquid();
venueConformance(hl.plugin, {
  limits: PERP_LIMITS,
  actions: {
    ok: { venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.01", orderType: "ioc" },
    outOfScope: { venue: "hyperliquid", type: "order", market: "SOL", side: "buy", size: "1", orderType: "ioc" },
    reducing: { venue: "hyperliquid", type: "cancel", market: "ETH", cloid: CLOID },
  },
  breakData: (on) => (hl.s.down = on),
  breakReconcile: (on) => {
    hl.s.reads = 0;
    hl.s.emptyFrom = on ? 3 : Number.POSITIVE_INFINITY;
  },
});

const lend = fakeLending();
venueConformance(defineVenue({ id: "fake-lend", kind: "lending", label: "Fake lending", create: (ctx) => lendingVenue(ctx, lend.connector) }), {
  limits: { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 20_000, max_trade_usd: 10_000 },
  actions: {
    ok: { venue: "fake-lend", type: "supply", asset: "WETH", amount: "1" },
    outOfScope: { venue: "fake-lend", type: "borrow", asset: "WETH", amount: "1" },
    reducing: { venue: "fake-lend", type: "repay", asset: "USDC", amount: "100" },
    foreignDestination: { venue: "fake-lend", type: "supply", asset: "WETH", amount: "1", onBehalfOf: FOREIGN },
  },
  breakData: (on) => (lend.state.faults.data = on),
  breakReconcile: (on) => (lend.state.faults.reconcile = on),
});

const spot = fakeSpot();
venueConformance(defineVenue({ id: "fake-spot", kind: "spot", label: "Fake spot", create: (ctx) => spotVenue(ctx, spot.connector) }), {
  limits: { pairs: [["USDC", "WETH"]], max_trade_usd: 5000, max_slippage_bps: 30, max_price_deviation_vs_oracle_bps: 50 },
  actions: {
    ok: { venue: "fake-spot", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "1000" },
    outOfScope: { venue: "fake-spot", type: "swap", tokenIn: "USDC", tokenOut: "WBTC", amountIn: "1000" },
    foreignDestination: { venue: "fake-spot", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "1000", recipient: FOREIGN },
  },
  breakData: (on) => (spot.state.faults.data = on),
  breakReconcile: (on) => (spot.state.faults.reconcile = on),
});

const perp = fakePerp();
venueConformance(defineVenue({ id: "fake-perp", kind: "perp", label: "Fake perp", create: (ctx) => perpVenue(ctx, perp.connector) }), {
  limits: PERP_LIMITS,
  actions: {
    ok: { venue: "fake-perp", type: "order", market: "ETH", side: "buy", size: "0.1", orderType: "ioc" },
    outOfScope: { venue: "fake-perp", type: "order", market: "BTC", side: "buy", size: "0.01", orderType: "ioc" },
    reducing: { venue: "fake-perp", type: "cancel", market: "ETH", cloid: CLOID },
  },
  breakData: (on) => (perp.state.faults.data = on),
  breakReconcile: (on) => (perp.state.faults.reconcile = on),
});
