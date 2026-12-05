// __VENUE_LABEL__: a spot venue for Mandate. The spot kit runs every mandate check; you write the connector.
// The in-memory pool below passes the conformance battery: replace each method with your venue's reads and transport.
import { defineVenue, spotVenue, type SpotConnector, type SwapAction } from "mandate-harness/sdk";

type Order = { a: SwapAction; minAmountOut: number };

export function memoryPool() {
  const state = {
    /** Test hooks: reads fail (the venue must fail closed), or the venue reports a fill that differs. */
    down: false,
    badFill: false,
    /** Independent oracle prices in USD, never the pool's own price. */
    prices: { WETH: 3000, USDC: 1 } as Record<string, number>,
    balances: { WETH: 10, USDC: 50_000 } as Record<string, number>,
    /** Pool output against the oracle: 0.999 is 10 bps worse. */
    rate: 0.999,
    sent: [] as Order[],
  };
  const read = <T>(x: T): T => {
    if (state.down) throw new Error("__VENUE_ID__ is unreachable");
    return x;
  };
  const out = (a: SwapAction) => (Number(a.amountIn) * state.prices[a.tokenIn] * state.rate) / state.prices[a.tokenOut];
  const connector: SpotConnector<Order> = {
    tokens: async () => [{ symbol: "WETH", decimals: 18 }, { symbol: "USDC", decimals: 6 }],
    price: async (token) => read(state.prices[token]),
    quote: async (a) => read({ amountOut: out(a) }),
    balance: async (token) => read(state.balances[token] ?? 0),
    // Your payload: calldata or a signed order that enforces minAmountOut on the venue itself.
    build: async (a, { minAmountOut }) => ({ a, minAmountOut }),
    simulate: async (o) => ({ pass: true, detail: "in-memory pool", amountOut: out(o.a) }),
    submit: async (o) => {
      state.sent.push(o);
      return { ref: `memory-${state.sent.length}` };
    },
    reconcile: async () => (state.badFill ? { pass: false, detail: "fill differs from the simulation" } : { pass: true, detail: "filled" }),
    positions: async () => Object.entries(state.balances).map(([token, amount]) => ({ token, amount, usd: amount * state.prices[token] })),
  };
  return { state, connector };
}

export const pool = memoryPool();

export default defineVenue({
  id: "__VENUE_ID__",
  kind: "spot",
  label: "__VENUE_LABEL__",
  create: (ctx) => spotVenue(ctx, pool.connector),
});
