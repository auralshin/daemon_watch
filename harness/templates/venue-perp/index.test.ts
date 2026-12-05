// The standard battery every venue should pass: schema, mandate scope, fail closed, the risk-reducing path (cancel),
// the approval hold and a reconcile mismatch, through the real gate pipeline. Perp actions have no destination field.
import { venueConformance } from "mandate-harness/sdk/testing";
import plugin, { exchange } from "./index.ts";

const venue = plugin.id;

venueConformance(plugin, {
  limits: { markets: ["ETH"], max_leverage: 3, max_notional_usd: 10_000, price_band_bps: 50, max_slippage_bps: 30, min_liquidation_distance_pct: 15, max_open_orders: 10, max_book_depth_share: 0.1 },
  actions: {
    ok: { venue, type: "order", market: "ETH", side: "buy", size: "0.1", orderType: "ioc" },
    outOfScope: { venue, type: "order", market: "BTC", side: "buy", size: "0.01", orderType: "ioc" },
    reducing: { venue, type: "cancel", market: "ETH", cloid: `0x${"ab".repeat(16)}` },
  },
  breakData: (on) => (exchange.state.down = on),
  breakReconcile: (on) => (exchange.state.badFill = on),
});
