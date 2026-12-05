// The standard battery every venue should pass: schema, mandate scope, pinned recipient, fail closed,
// the approval hold and a reconcile mismatch, through the real gate pipeline. Spot swaps have no risk-reducing action.
import { venueConformance } from "mandate-harness/sdk/testing";
import plugin, { pool } from "./index.ts";

const venue = plugin.id;

venueConformance(plugin, {
  limits: { pairs: [["USDC", "WETH"]], max_trade_usd: 5000, max_slippage_bps: 30, max_price_deviation_vs_oracle_bps: 50 },
  actions: {
    ok: { venue, type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "1000" },
    outOfScope: { venue, type: "swap", tokenIn: "USDC", tokenOut: "WBTC", amountIn: "1000" },
    foreignDestination: { venue, type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "1000", recipient: "0x000000000000000000000000000000000000dEaD" },
  },
  breakData: (on) => (pool.state.down = on),
  breakReconcile: (on) => (pool.state.badFill = on),
});
