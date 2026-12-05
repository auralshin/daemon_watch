// In-memory connectors for the three kits, with switchable faults: for kit tests, the conformance run and scaffolds.
import type { LendingAction, PerpAction, SwapAction } from "../../core/types.ts";
import type { LendingAccount, LendingAsset, LendingConnector } from "../kits/lending.ts";
import type { PerpAccount, PerpConnector, PerpMarket } from "../kits/perp.ts";
import type { SpotConnector } from "../kits/spot.ts";

export const FAKE_ACCOUNT = "0x00000000000000000000000000000000000000a1";
/** data: price, market and account reads throw. reconcile: the venue reports a fill that differs. */
export type Faults = { data: boolean; reconcile: boolean };

function common<P>(faults: Faults) {
  const sent: P[] = [];
  return {
    sent,
    guard(what: string) {
      if (faults.data) throw new Error(`${what} unavailable`);
    },
    simulate: async () => ({ pass: true, detail: "fake simulation ok" }),
    submit: async (p: P) => {
      sent.push(p);
      return { ref: `fake-${sent.length}` };
    },
    reconcile: async () => (faults.reconcile ? { pass: false, detail: "fill differs from the simulation" } : { pass: true, detail: "filled" }),
  };
}

export function fakeLending(init: { prices?: Record<string, number>; assets?: LendingAsset[]; account?: LendingAccount } = {}) {
  const faults: Faults = { data: false, reconcile: false };
  const state = {
    faults,
    prices: init.prices ?? { WETH: 3000, USDC: 1 },
    assets: init.assets ?? [
      { symbol: "WETH", decimals: 18, collateralFactorBps: 8300, borrowable: true },
      { symbol: "USDC", decimals: 6, collateralFactorBps: 7800, borrowable: true },
    ],
    account: init.account ?? { collateral: [{ asset: "WETH", usd: 30_000 }], debt: [{ asset: "USDC", usd: 5_000 }] },
  };
  const c = common<LendingAction>(faults);
  const connector: LendingConnector<LendingAction> = {
    assets: async () => (c.guard("assets"), state.assets),
    account: async () => (c.guard("account"), state.account),
    price: async (a) => (c.guard(`${a} price`), state.prices[a]),
    build: async (a) => a,
    simulate: c.simulate,
    submit: c.submit,
    reconcile: c.reconcile,
  };
  return { connector, state, sent: c.sent };
}

export function fakeSpot(init: { prices?: Record<string, number>; balances?: Record<string, number>; rate?: number } = {}) {
  const faults: Faults = { data: false, reconcile: false };
  const state = { faults, prices: init.prices ?? { WETH: 3000, USDC: 1 }, balances: init.balances ?? { WETH: 10, USDC: 50_000 }, /** Pool output vs the oracle: 0.999 is 10 bps worse. */ rate: init.rate ?? 0.999 };
  const c = common<{ a: SwapAction; minAmountOut: number }>(faults);
  const connector: SpotConnector<{ a: SwapAction; minAmountOut: number }> = {
    tokens: async () => [{ symbol: "WETH", decimals: 18 }, { symbol: "USDC", decimals: 6 }],
    price: async (t) => (c.guard(`${t} price`), state.prices[t]),
    quote: async (a) => (c.guard("quote"), { amountOut: (Number(a.amountIn) * state.prices[a.tokenIn] * state.rate) / state.prices[a.tokenOut] }),
    balance: async (t) => (c.guard(`${t} balance`), state.balances[t] ?? 0),
    build: async (a, { minAmountOut }) => ({ a, minAmountOut }),
    simulate: async (p) => ({ pass: true, detail: "fake simulation ok", amountOut: (Number(p.a.amountIn) * state.prices[p.a.tokenIn] * state.rate) / state.prices[p.a.tokenOut] }),
    submit: c.submit,
    reconcile: c.reconcile,
    positions: async () => Object.entries(state.balances).map(([token, amount]) => ({ token, amount, usd: amount * state.prices[token] })),
  };
  return { connector, state, sent: c.sent };
}

export function fakePerp(init: { account?: PerpAccount; markets?: Record<string, Omit<PerpMarket, "name">> } = {}) {
  const faults: Faults = { data: false, reconcile: false };
  const eth: Omit<PerpMarket, "name"> = {
    maxLeverage: 25,
    markPx: 3000,
    oraclePx: 3000,
    book: { bids: [{ px: 2999.9, sz: 5 }, { px: 2999.5, sz: 10 }], asks: [{ px: 3000.1, sz: 5 }, { px: 3000.5, sz: 10 }] },
  };
  const state = { faults, markets: init.markets ?? { ETH: eth, BTC: { ...eth, markPx: 60_000, oraclePx: 60_000, book: { bids: [{ px: 59_999, sz: 1 }], asks: [{ px: 60_001, sz: 1 }] } } }, account: init.account ?? { equityUsd: 10_000, availableUsd: 10_000, positions: [], openOrders: [], leverage: { ETH: 1, BTC: 1 } } };
  const c = common<PerpAction>(faults);
  const connector: PerpConnector<PerpAction> = {
    market: async (name) => {
      c.guard(`${name} market`);
      const m = state.markets[name];
      if (!m) throw new Error(`no market ${name}`);
      return { name, ...m };
    },
    account: async () => (c.guard("account"), state.account),
    build: async (a) => a,
    simulate: c.simulate,
    submit: c.submit,
    reconcile: c.reconcile,
  };
  return { connector, state, sent: c.sent };
}
