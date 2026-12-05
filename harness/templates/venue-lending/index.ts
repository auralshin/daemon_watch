// __VENUE_LABEL__: a lending venue for Mandate. The lending kit runs every mandate check; you write the connector.
// The in-memory market below passes the conformance battery: replace each method with your venue's reads and transport.
import { defineVenue, lendingVenue, type LendingAccount, type LendingAction, type LendingAsset, type LendingConnector } from "mandate-harness/sdk";

export function memoryMarket() {
  const state = {
    /** Test hooks: reads fail (the venue must fail closed), or the venue reports a fill that differs. */
    down: false,
    badFill: false,
    prices: { WETH: 3000, USDC: 1 } as Record<string, number>,
    assets: [
      { symbol: "WETH", decimals: 18, collateralFactorBps: 8300, borrowable: true },
      { symbol: "USDC", decimals: 6, collateralFactorBps: 7800, borrowable: true },
    ] as LendingAsset[],
    account: { collateral: [{ asset: "WETH", usd: 30_000 }], debt: [{ asset: "USDC", usd: 5_000 }] } as LendingAccount,
    sent: [] as LendingAction[],
  };
  const read = <T>(x: T): T => {
    if (state.down) throw new Error("__VENUE_ID__ is unreachable");
    return x;
  };
  const connector: LendingConnector<LendingAction> = {
    assets: async () => read(state.assets),
    account: async () => read(state.account),
    price: async (asset) => read(state.prices[asset]),
    // Your payload: calldata, a signed request, an API body. The kit hands it back to simulate, submit and reconcile.
    build: async (a) => a,
    simulate: async () => ({ pass: true, detail: "in-memory market: always fills" }),
    submit: async (a) => {
      state.sent.push(a);
      return { ref: `memory-${state.sent.length}` };
    },
    reconcile: async () => (state.badFill ? { pass: false, detail: "fill differs from the simulation" } : { pass: true, detail: "filled" }),
  };
  return { state, connector };
}

export const market = memoryMarket();

export default defineVenue({
  id: "__VENUE_ID__",
  kind: "lending",
  label: "__VENUE_LABEL__",
  create: (ctx) => lendingVenue(ctx, market.connector),
});
