// The standard battery every venue should pass: schema, mandate scope, pinned destinations, fail closed,
// the risk-reducing path, the approval hold and a reconcile mismatch, through the real gate pipeline.
import { venueConformance } from "mandate-harness/sdk/testing";
import plugin, { market } from "./index.ts";

const venue = plugin.id;

venueConformance(plugin, {
  limits: { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 20_000, max_trade_usd: 10_000 },
  actions: {
    ok: { venue, type: "supply", asset: "WETH", amount: "1" },
    outOfScope: { venue, type: "borrow", asset: "WETH", amount: "1" },
    reducing: { venue, type: "repay", asset: "USDC", amount: "100" },
    foreignDestination: { venue, type: "supply", asset: "WETH", amount: "1", onBehalfOf: "0x000000000000000000000000000000000000dEaD" },
  },
  breakData: (on) => (market.state.down = on),
  breakReconcile: (on) => (market.state.badFill = on),
});
