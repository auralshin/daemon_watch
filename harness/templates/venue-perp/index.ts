// __VENUE_LABEL__: a perp venue for Mandate. The perp kit runs every mandate check; you write the connector.
// The in-memory exchange below passes the conformance battery: replace each method with your venue's reads and transport.
import { defineVenue, perpVenue, type PerpAccount, type PerpAction, type PerpConnector, type PerpMarket } from "mandate-harness/sdk";

export function memoryExchange() {
  const book = { bids: [{ px: 2999.9, sz: 5 }, { px: 2999.5, sz: 10 }], asks: [{ px: 3000.1, sz: 5 }, { px: 3000.5, sz: 10 }] };
  const state = {
    /** Test hooks: reads fail (the venue must fail closed), or the venue reports a fill that differs. */
    down: false,
    badFill: false,
    markets: {
      ETH: { maxLeverage: 25, markPx: 3000, oraclePx: 3000, book },
      BTC: { maxLeverage: 25, markPx: 60_000, oraclePx: 60_000, book: { bids: [{ px: 59_999, sz: 1 }], asks: [{ px: 60_001, sz: 1 }] } },
    } as Record<string, Omit<PerpMarket, "name">>,
    account: { equityUsd: 10_000, availableUsd: 10_000, positions: [], openOrders: [], leverage: { ETH: 1, BTC: 1 } } as PerpAccount,
    sent: [] as PerpAction[],
  };
  const read = <T>(x: T): T => {
    if (state.down) throw new Error("__VENUE_ID__ is unreachable");
    return x;
  };
  const connector: PerpConnector<PerpAction> = {
    market: async (name) => {
      const m = read(state.markets)[name];
      if (!m) throw new Error(`no market ${name}`);
      return { name, ...m };
    },
    account: async () => read(state.account),
    // Your payload: a signed order, cancel or leverage request.
    build: async (a) => a,
    simulate: async () => ({ pass: true, detail: "in-memory exchange: always fills" }),
    submit: async (a) => {
      state.sent.push(a);
      return { ref: `memory-${state.sent.length}` };
    },
    reconcile: async () => (state.badFill ? { pass: false, detail: "fill differs from the simulation" } : { pass: true, detail: "filled" }),
  };
  return { state, connector };
}

export const exchange = memoryExchange();

export default defineVenue({
  id: "__VENUE_ID__",
  kind: "perp",
  label: "__VENUE_LABEL__",
  create: (ctx) => perpVenue(ctx, exchange.connector),
});
