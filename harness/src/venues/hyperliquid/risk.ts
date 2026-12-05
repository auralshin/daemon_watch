// Gate-4 rules for Hyperliquid, as pure functions over the action, the mandate, market data and the account.
// Both the paper and the live adapter feed them, so a preview gives the same verdict in either mode.
import { roundPrice, roundSize } from "../../core/perp-math.ts";
import type { Mandate } from "../../core/mandate.ts";
import type { GateOutcome, PerpLeverageAction, PerpOrderAction } from "../../core/types.ts";
import type { Book, MarketCtx, MarketInfo } from "./info.ts";
import { FEES, bestAsk, bestBid, marginReleaseShortfall, positionLiqDistancePct, projectFill, walkBook, type PerpPosition, type Side, type Tif } from "./paper.ts";

export type HlLimits = NonNullable<Mandate["venues"]["hyperliquid"]>;
export const MIN_NOTIONAL_USD = 10;

/** What risk needs to know about the account, from memory (paper) or the venue (live). */
export type AccountView = {
  position(market: string): (PerpPosition & { cross?: boolean }) | undefined;
  openOrderCount: number;
  /** Size of resting orders on this side that could still add to the position. */
  pendingSize(market: string, side: Side): number;
  availableUsd: number;
  leverage(market: string): number;
};

export type OrderPlan = {
  market: MarketInfo;
  ctx: MarketCtx;
  book: Book;
  mid: number;
  side: Side;
  tif: Tif;
  reduceOnly: boolean;
  size: number;
  sizeWire: string;
  px: number;
  pxWire: string;
  /** Takes liquidity on arrival (IOC, or a limit through the opposite best). */
  marketable: boolean;
  /** Expected average fill price if the whole size fills: book walk for the taking part, limit for the rest. */
  fillPx: number;
  /** Size the visible book fills now. */
  takerSz: number;
};

const bpsFrom = (px: number, ref: number) => Math.abs(px / ref - 1) * 10_000;
const usd = (n: number) => `$${n.toFixed(2)}`;

/** Rounds to the venue's tick and lot toward safety: sizes down, buys down, sells up. */
export function planOrder(a: PerpOrderAction, market: MarketInfo, ctx: MarketCtx, book: Book, hl: HlLimits): OrderPlan | { error: string } {
  const sizeWire = roundSize(Number(a.size), market.szDecimals);
  const size = Number(sizeWire);
  if (!(size > 0)) return { error: `size ${a.size} rounds to zero at ${market.szDecimals} decimals` };
  const bid = bestBid(book);
  const ask = bestAsk(book);
  const mid = bid !== undefined && ask !== undefined ? (bid + ask) / 2 : ctx.midPx;
  if (!mid || !(mid > 0)) throw new Error(`no mid price for ${market.name}`);
  const buy = a.side === "buy";
  const tif: Tif = a.orderType === "ioc" ? "Ioc" : a.orderType === "alo" ? "Alo" : "Gtc";
  let raw: number;
  if (tif === "Ioc") {
    const protectedPx = mid * (1 + ((buy ? 1 : -1) * hl.max_slippage_bps) / 10_000);
    raw = a.price === undefined ? protectedPx : buy ? Math.min(Number(a.price), protectedPx) : Math.max(Number(a.price), protectedPx);
  } else {
    if (a.price === undefined) return { error: `${a.orderType} orders need a price` };
    raw = Number(a.price);
  }
  const pxWire = roundPrice(raw, market.szDecimals, buy ? "down" : "up");
  const px = Number(pxWire);
  const opposite = buy ? book.asks : book.bids;
  const marketable = tif === "Ioc" || (opposite.length > 0 && (buy ? opposite[0].px <= px : opposite[0].px >= px));
  const walk = marketable && tif !== "Alo" ? walkBook(opposite, a.side, size, px) : { filled: 0, avgPx: px };
  const takerSz = walk.filled;
  const restSz = tif === "Ioc" ? 0 : size - takerSz;
  const fillPx = takerSz + restSz > 0 ? (takerSz * (takerSz > 0 ? walk.avgPx : 0) + restSz * px) / (takerSz + restSz) : px;
  return { market, ctx, book, mid, side: a.side, tif, reduceOnly: !!a.reduceOnly, size, sizeWire, px, pxWire, marketable, fillPx, takerSz };
}

type Verdict = GateOutcome & { usdNotional?: number };

export function checkOrder(p: OrderPlan, acct: AccountView, hl: HlLimits): Verdict {
  const m = p.market.name;
  const notional = p.size * p.px;
  const fail = (detail: string, nearest?: string): Verdict => ({ pass: false, detail, ...(nearest ? { nearest } : {}) });

  if (p.tif === "Alo" && p.marketable) return fail(`post-only ${p.side} at ${p.pxWire} would cross the book (best ${p.side === "buy" ? bestAsk(p.book) : bestBid(p.book)})`);
  const band = bpsFrom(p.px, p.ctx.oraclePx);
  if (band > hl.price_band_bps) return fail(`price ${p.pxWire} is ${band.toFixed(0)} bps from oracle ${p.ctx.oraclePx}, band ${hl.price_band_bps} bps`);
  if (p.marketable && bpsFrom(p.px, p.mid) > hl.max_slippage_bps + 1e-6)
    return fail(`taking limit ${p.pxWire} is ${bpsFrom(p.px, p.mid).toFixed(0)} bps from mid ${p.mid}, slippage cap ${hl.max_slippage_bps} bps`);

  if (p.tif !== "Ioc" && acct.openOrderCount + 1 > hl.max_open_orders) return fail(`${acct.openOrderCount} open orders, cap ${hl.max_open_orders}`);
  const pos = acct.position(m);
  if (p.reduceOnly) {
    if (!pos || (p.side === "buy") === pos.size > 0) return fail(`reduce-only ${p.side} would not reduce the ${m} position (${pos ? pos.size : 0})`);
    return { pass: true, detail: `reduce-only ${p.side} ${p.sizeWire} ${m} limit ${p.pxWire}, inside band`, usdNotional: Math.min(p.size, Math.abs(pos.size)) * p.px };
  }

  if (pos?.cross) return fail(`${m} position is cross-margined; the harness trades isolated only`);
  const lev = acct.leverage(m);
  const levCap = Math.min(hl.max_leverage, p.market.maxLeverage);
  if (lev > levCap) return fail(`${m} leverage ${lev}x is above the cap ${levCap}x`, `set leverage to ${Math.floor(levCap)}x first`);
  if (notional < MIN_NOTIONAL_USD) return fail(`order value ${usd(notional)} is below the venue minimum $${MIN_NOTIONAL_USD}`);
  const maxSz = roundSize(hl.max_notional_usd / p.px, p.market.szDecimals);
  if (notional > hl.max_notional_usd) return fail(`order value ${usd(notional)} is above the cap $${hl.max_notional_usd}`, `size ${maxSz}`);

  // Liquidity we would take or later need to exit through: the opposite side, within the price band of mid.
  const opposite = p.side === "buy" ? p.book.asks : p.book.bids;
  const depth = opposite.filter((l) => bpsFrom(l.px, p.mid) <= hl.price_band_bps).reduce((s, l) => s + l.sz, 0);
  if (p.size > hl.max_book_depth_share * depth)
    return fail(`size ${p.sizeWire} is over ${(hl.max_book_depth_share * 100).toFixed(0)}% of the ${depth} ${m} visible inside ${hl.price_band_bps} bps`, `size ${roundSize(hl.max_book_depth_share * depth, p.market.szDecimals)}`);

  // Project as if every resting order on this side fills too, so stacked small orders cannot pass the caps one by one.
  const pending = acct.pendingSize(m, p.side);
  const proj = projectFill(pos, { market: m, side: p.side, size: p.size + pending, px: p.fillPx, leverage: lev, maxLeverage: p.market.maxLeverage });
  const fee = (p.size + pending) * p.fillPx * (p.takerSz > 0 ? FEES.taker : FEES.maker);
  if (proj.cashOut + fee > acct.availableUsd) return fail(`needs ${usd(proj.cashOut + fee)} margin and fees, ${usd(acct.availableUsd)} available`);
  if (proj.position) {
    const posUsd = Math.abs(proj.position.size) * p.ctx.markPx;
    if (posUsd > hl.max_notional_usd) return fail(`${m} position would be ${usd(posUsd)}${pending > 0 ? " with resting orders" : ""}, cap $${hl.max_notional_usd}`);
    const dist = positionLiqDistancePct(proj.position, p.ctx.markPx);
    if (dist < hl.min_liquidation_distance_pct)
      return fail(`liquidation would be ${dist.toFixed(1)}% from mark, minimum ${hl.min_liquidation_distance_pct}%`, "lower leverage or size");
    return { pass: true, detail: `${p.side} ${p.sizeWire} ${m} limit ${p.pxWire} (worst case ${usd(notional)}, ${lev}x isolated, liquidation ${Number.isFinite(dist) ? `${dist.toFixed(1)}% away` : "unreachable"})`, usdNotional: notional };
  }
  return { pass: true, detail: `${p.side} ${p.sizeWire} ${m} limit ${p.pxWire} closes the position (${usd(notional)})`, usdNotional: notional };
}

export function checkLeverage(a: PerpLeverageAction, market: MarketInfo, ctx: MarketCtx, acct: AccountView, hl: HlLimits): Verdict {
  const cap = Math.min(hl.max_leverage, market.maxLeverage);
  if (a.leverage > cap) return { pass: false, detail: `${a.leverage}x is above the ${a.market} cap ${cap}x`, nearest: `${Math.floor(cap)}x` };
  const pos = acct.position(a.market);
  if (pos) {
    if (pos.cross) return { pass: false, detail: `${a.market} position is cross-margined; the harness trades isolated only` };
    const margin = (Math.abs(pos.size) * pos.entryPx) / a.leverage;
    if (margin - pos.margin > acct.availableUsd) return { pass: false, detail: `needs ${usd(margin - pos.margin)} more margin, ${usd(acct.availableUsd)} available` };
    const short = margin < pos.margin ? marginReleaseShortfall(pos, margin, a.leverage, ctx.markPx) : 0;
    if (short > 1e-9) return { pass: false, detail: `${a.leverage}x would release margin the ${a.market} position needs: ${usd(short)} short of the venue's transfer requirement` };
    const dist = positionLiqDistancePct({ ...pos, margin, leverage: a.leverage }, ctx.markPx);
    if (dist < hl.min_liquidation_distance_pct) return { pass: false, detail: `liquidation would be ${dist.toFixed(1)}% from mark, minimum ${hl.min_liquidation_distance_pct}%` };
  }
  return { pass: true, detail: `${a.market} isolated ${a.leverage}x (cap ${cap}x)`, usdNotional: 0 };
}
