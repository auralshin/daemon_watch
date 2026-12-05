// Shared helpers for strategies: mandate-derived defaults, portfolio reads and action builders.
// Every number leaves through a formatter that returns undefined unless the value is finite and positive,
// so a strategy never emits a string the gate-1 schema would reject (NaN, exponent, sign).
import type { LendingAction, LpAction, PerpCancelAction, PerpOrderAction, SwapAction, VenueId, VenueKind } from "../../core/types.ts";
import { loadMandate } from "../../core/mandate.ts";
import { roundPrice, roundSize } from "../../core/perp-math.ts";
import type { Bar, MarketView, PortfolioView, SimEvent } from "../types.ts";
import { DEFAULT_SIM_VENUES } from "../venues/common.ts";

const { mandate } = loadMandate(new URL("../../../mandate.json", import.meta.url));
const hl = mandate.venues.hyperliquid;
const aave = mandate.venues["aave-v3"];

/** Default clip: under the auto-approve size (with room for price moves) so sim fills never wait for a human. */
export const CLIP_USD = Math.floor(mandate.portfolio.auto_approve_below_usd * 0.75);
export const MAX_PERP_NOTIONAL_USD = hl?.max_notional_usd ?? CLIP_USD;
export const AAVE_MIN_HF = aave?.min_health_factor ?? 1.6;
export const AAVE_MAX_BORROW_USD = aave?.max_borrow_usd ?? CLIP_USD;

/** Positions worth less than this are rounding dust, treated as flat. */
export const DUST_USD = 1;
const TOKEN_DECIMALS = 6;
const SZ_DECIMALS: Record<string, number> = { BTC: 5, ETH: 4 };
const SPOT_TOKEN: Record<string, string> = { BTC: "WBTC", ETH: "WETH" };

const szDecimals = (market: string) => SZ_DECIMALS[market] ?? 2;
export const spotToken = (market: string) => SPOT_TOKEN[market] ?? market;

/** Market of a bar event, else undefined: strategies act only on bars, so funding or timer events never re-send an entry. */
export function barFor(ev: SimEvent): string | undefined {
  return ev.kind === "bar" ? ev.market : undefined;
}

export function closes(mkt: MarketView, market: string, n: number): number[] | undefined {
  const h = mkt.history(market, n);
  return h.length >= n ? h.map((b) => b.c) : undefined;
}

export function history(mkt: MarketView, market: string, n: number): Bar[] | undefined {
  const h = mkt.history(market, n);
  return h.length >= n ? h : undefined;
}

/** Sample mean and stdev (Welford). */
export function meanStd(xs: readonly number[]): { mean: number; sd: number } {
  let mean = 0, m2 = 0;
  xs.forEach((x, i) => {
    const d = x - mean;
    mean += d / (i + 1);
    m2 += d * (x - mean);
  });
  return { mean, sd: xs.length > 1 ? Math.sqrt(m2 / (xs.length - 1)) : 0 };
}

export function logReturns(cs: readonly number[]): number[] {
  return cs.slice(1).map((c, i) => Math.log(c / cs[i]));
}

// ---------- portfolio reads (assumed SimPosition conventions, see the C2 handback) ----------

/** The venue the run trades for a kind; a portfolio view without venueOf means the built-in venues. */
export const venueFor = (pf: PortfolioView, kind: VenueKind): VenueId => pf.venueOf?.(kind) ?? DEFAULT_SIM_VENUES[kind];

/** Signed perp size in base units (short < 0); 0 when it is dust. */
export function perpSize(pf: PortfolioView, market: string, mid: number): number {
  const s = pf.positions().filter((p) => p.venue === venueFor(pf, "perp") && p.market === market).reduce((a, p) => a + p.size, 0);
  return Math.abs(s * mid) < DUST_USD ? 0 : s;
}

/** Wallet token balance from swaps: the run's spot venue, market = token symbol. */
export function spotSize(pf: PortfolioView, token: string, mid: number): number {
  const s = pf.positions().filter((p) => p.venue === venueFor(pf, "spot") && p.market === token).reduce((a, p) => a + p.size, 0);
  return s * mid < DUST_USD ? 0 : s;
}

/** Lending book on one venue: positive usd is supply, negative usd is debt. */
export function lendingBook(pf: PortfolioView, venue: VenueId): { collateralUsd: number; debtUsd: number } {
  let collateralUsd = 0, debtUsd = 0;
  for (const p of pf.positions()) {
    if (p.venue !== venue) continue;
    if (p.usd > 0) collateralUsd += p.usd;
    else debtUsd -= p.usd;
  }
  return { collateralUsd, debtUsd };
}

export type LpPosition = { lowerPx: string; upperPx: string; usd: number };

/** LP positions as sim/venues/amm.ts reports them: market "LP <lower>-<upper>", the exact strings lp-remove must repeat. */
export function lpPositions(pf: PortfolioView): LpPosition[] {
  return pf.positions().flatMap((p) => {
    const m = p.venue === venueFor(pf, "spot") ? /^LP (\d{1,30}(?:\.\d{1,18})?)-(\d{1,30}(?:\.\d{1,18})?)$/.exec(p.market) : null;
    return m && p.usd >= DUST_USD ? [{ lowerPx: m[1], upperPx: m[2], usd: p.usd }] : [];
  });
}

// ---------- formatters ----------

/** Rounded down so a sell or supply never exceeds the balance. */
function amount(x: number, decimals = TOKEN_DECIMALS): string | undefined {
  if (!Number.isFinite(x) || x <= 0) return undefined;
  const f = 10 ** decimals;
  const r = Math.floor(x * f) / f;
  return r > 0 ? r.toFixed(decimals) : undefined;
}

function perpQty(x: number, market: string): string | undefined {
  if (!Number.isFinite(x) || x <= 0) return undefined;
  const s = roundSize(x, szDecimals(market));
  return Number(s) > 0 ? s : undefined;
}

function perpPx(x: number, market: string, mode: "down" | "up"): string | undefined {
  return Number.isFinite(x) && x > 0 ? roundPrice(x, szDecimals(market), mode) : undefined;
}

// ---------- action builders ----------

type R<T> = T & { rationale?: string };

export const defined = <T>(xs: (T | undefined)[]): T[] => xs.filter((x): x is T => x !== undefined);

export function ioc(market: string, side: "buy" | "sell", sizeBase: number, rationale: string, reduceOnly = false, venue = DEFAULT_SIM_VENUES.perp): R<PerpOrderAction> | undefined {
  const size = perpQty(sizeBase, market);
  return size ? { venue, type: "order", market, side, size, orderType: "ioc", ...(reduceOnly ? { reduceOnly } : {}), rationale } : undefined;
}

export function alo(market: string, side: "buy" | "sell", sizeBase: number, px: number, rationale: string, reduceOnly = false, venue = DEFAULT_SIM_VENUES.perp): R<PerpOrderAction> | undefined {
  const size = perpQty(sizeBase, market);
  const price = perpPx(px, market, side === "buy" ? "down" : "up");
  return size && price ? { venue, type: "order", market, side, size, orderType: "alo", price, ...(reduceOnly ? { reduceOnly } : {}), rationale } : undefined;
}

/** Maker-first: an ALO at the simulated touch (best bid for a buy, best ask for a sell). */
export function aloAtTouch(mkt: MarketView, market: string, side: "buy" | "sell", sizeBase: number, rationale: string, reduceOnly = false, venue = DEFAULT_SIM_VENUES.perp) {
  const hs = mkt.halfSpreadBps(market) / 10_000;
  const mid = mkt.mid(market);
  return alo(market, side, sizeBase, side === "buy" ? mid * (1 - hs) : mid * (1 + hs), rationale, reduceOnly, venue);
}

export function cancelAll(pf: PortfolioView, market: string): PerpCancelAction[] {
  return pf.openOrders().filter((o) => o.market === market).map((o) => ({ venue: venueFor(pf, "perp"), type: "cancel", market, cloid: o.cloid }));
}

export function swap(tokenIn: string, tokenOut: string, amountIn: number, rationale: string, venue = DEFAULT_SIM_VENUES.spot): R<SwapAction> | undefined {
  const a = amount(amountIn, tokenIn === "USDC" ? 2 : TOKEN_DECIMALS);
  return a ? { venue, type: "swap", tokenIn, tokenOut, amountIn: a, rationale } : undefined;
}

export function lend(venue: VenueId, type: LendingAction["type"], asset: string, x: number, rationale: string): R<LendingAction> | undefined {
  const a = amount(x, asset === "USDC" ? 2 : TOKEN_DECIMALS);
  return a ? { venue, type, asset, amount: a, rationale } : undefined;
}

export function lpAdd(pair: [string, string], lowerPx: number, upperPx: number, amountUsd: number, rationale: string, venue = DEFAULT_SIM_VENUES.spot): R<LpAction> | undefined {
  const lo = amount(lowerPx), hi = amount(upperPx), usd = amount(amountUsd, 2);
  return lo && hi && usd && lowerPx < upperPx ? { venue, type: "lp-add", pair, lowerPx: lo, upperPx: hi, amountUsd: usd, rationale } : undefined;
}

/** Removes the whole position: the amount is rounded up so it covers the value. */
export function lpRemove(pair: [string, string], pos: LpPosition, rationale: string, venue = DEFAULT_SIM_VENUES.spot): R<LpAction> {
  return { venue, type: "lp-remove", pair, lowerPx: pos.lowerPx, upperPx: pos.upperPx, amountUsd: (Math.ceil(pos.usd * 100) / 100).toFixed(2), rationale };
}
