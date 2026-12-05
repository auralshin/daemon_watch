// Perp kit: orders, cancels and leverage through any venue whose connector reports markets and the account.
// Standard checks: market allow-list, leverage cap, price band vs the oracle, taking slippage vs mid, open-order cap,
// order and projected-position notional, visible-depth share, margin, isolated liquidation distance; missing market
// data fails closed. Cancels and reduce-only orders keep a path open.
import type { ActorContext, Built, PerpAction, Position, Reconciled, SimOutcome, Submitted, VenueAdapter } from "../../core/types.ts";
import type { PerpLimits } from "../../core/mandate.ts";
import { liquidationDistancePct, liquidationPrice, maintenanceLeverage } from "../../core/perp-math.ts";
import type { VenueContext } from "../types.ts";
import { amountOf, bpsFrom, limitsOf, need, no, ok, safeSnapshot, usdText } from "./common.ts";

export type PerpBookLevel = { px: number; sz: number };
export type PerpMarket = {
  name: string;
  /** The venue's own leverage cap for this market. */
  maxLeverage: number;
  markPx: number;
  oraclePx: number;
  midPx?: number;
  /** Visible book, best price first. */
  book: { bids: PerpBookLevel[]; asks: PerpBookLevel[] };
  delisted?: boolean;
};
export type PerpPosition = { market: string; /** Signed base size: negative is short. */ size: number; entryPx: number; leverage: number; liquidationPx?: number };
export type PerpAccount = {
  equityUsd: number;
  /** Margin free for new exposure. */
  availableUsd: number;
  positions: PerpPosition[];
  openOrders: { market: string; side: "buy" | "sell"; size: number; reduceOnly?: boolean }[];
  /** Isolated leverage set per market; a market not listed uses its position's leverage, and with neither risk fails closed. */
  leverage?: Record<string, number>;
};
export type PerpConnector<P = unknown> = {
  market(name: string): Promise<PerpMarket>;
  account(): Promise<PerpAccount>;
  build(a: PerpAction, ctx: ActorContext): Promise<P>;
  simulate(payload: P, ctx: ActorContext): Promise<SimOutcome>;
  submit(payload: P, ctx: ActorContext): Promise<Submitted>;
  reconcile(sub: Submitted, payload: P, ctx: ActorContext): Promise<Reconciled>;
};

/** Isolated margin: equity is the posted margin plus unrealised PnL; liquidation at the venue's maintenance rate. */
export function isolatedLiqDistancePct(size: number, entryPx: number, leverage: number, markPx: number, maxLeverage: number): number {
  const side = size > 0 ? 1 : -1;
  const abs = Math.abs(size);
  const equity = (abs * entryPx) / leverage + size * (markPx - entryPx);
  const liq = liquidationPrice({ markPx, side, size: abs, marginAvailable: equity - (abs * markPx) / maintenanceLeverage(maxLeverage), maxLeverage });
  return liquidationDistancePct(markPx, liq, side);
}

const checkedMarket = async (c: PerpConnector<unknown>, name: string) => {
  const m = await c.market(name);
  need(m.markPx, `${name} mark price`);
  need(m.oraclePx, `${name} oracle price`);
  need(m.maxLeverage, `${name} max leverage`);
  if (!m.book || !Array.isArray(m.book.bids) || !Array.isArray(m.book.asks)) throw new Error(`${name} order book is unavailable`);
  for (const l of [...m.book.bids, ...m.book.asks]) {
    need(l.px, `${name} book price`);
    amountOf(l.sz, `${name} book size`);
  }
  return m;
};
const checkedAccount = async (c: PerpConnector<unknown>) => {
  const a = await c.account();
  amountOf(a.equityUsd, "account equity");
  amountOf(a.availableUsd, "available margin");
  // A NaN here would turn every position cap, margin and liquidation check (and the portfolio's exposure sum) off.
  for (const p of a.positions) {
    if (!Number.isFinite(p.size)) throw new Error(`${p.market} position size is unavailable`);
    if (p.size === 0) continue;
    need(p.entryPx, `${p.market} entry price`);
    need(p.leverage, `${p.market} position leverage`);
    if (p.liquidationPx !== undefined) amountOf(p.liquidationPx, `${p.market} liquidation price`);
  }
  for (const o of a.openOrders) amountOf(o.size, `${o.market} open order size`);
  return a;
};

export function perpVenue<P>(ctx: VenueContext, c: PerpConnector<P>): VenueAdapter<PerpAction> {
  const limits = (actx: ActorContext) => limitsOf<PerpLimits>(actx, ctx.id);
  const positionOf = (acct: PerpAccount, market: string) => acct.positions.find((p) => p.market === market && p.size !== 0);

  return {
    id: ctx.id,
    kind: "perp",
    label: ctx.label,
    env: ctx.env,
    types: ["order", "cancel", "leverage"],

    async policy(a, actx) {
      const lim = limits(actx);
      if (!lim) return no(`${ctx.id} is not in the mandate`);
      // Cancels stay open for any market so orders left over from an older mandate can still be pulled.
      if (a.type === "cancel") return ok(`cancel ${a.cloid} on ${a.market}`);
      if (!lim.markets.includes(a.market)) return no(`${a.market} is not an allowed market`, lim.markets.join(", "));
      if (a.type === "leverage" && a.leverage > lim.max_leverage) return no(`${a.leverage}x is above the mandate cap ${lim.max_leverage}x`, `${Math.floor(lim.max_leverage)}x`);
      return ok(`${a.market} perp is in the mandate`);
    },

    async risk(a, actx) {
      const lim = limits(actx);
      if (!lim) return no(`${ctx.id} is not in the mandate`);
      if (a.type === "cancel") return { ...ok("cancels reduce risk"), usdNotional: 0 };
      const [m, acct] = await Promise.all([checkedMarket(c, a.market), checkedAccount(c)]);
      if (m.delisted) return no(`${a.market} is delisted`);
      const levCap = Math.min(lim.max_leverage, m.maxLeverage);
      const pos = positionOf(acct, a.market);

      if (a.type === "leverage") {
        if (a.leverage > levCap) return no(`${a.leverage}x is above the ${a.market} cap ${levCap}x`, `${Math.floor(levCap)}x`);
        if (pos) {
          const extra = (Math.abs(pos.size) * pos.entryPx) / a.leverage - (Math.abs(pos.size) * pos.entryPx) / pos.leverage;
          if (extra > acct.availableUsd) return no(`needs ${usdText(extra)} more margin, ${usdText(acct.availableUsd)} available`);
          const dist = isolatedLiqDistancePct(pos.size, pos.entryPx, a.leverage, m.markPx, m.maxLeverage);
          if (dist < lim.min_liquidation_distance_pct) return no(`liquidation would be ${dist.toFixed(1)}% from mark, minimum ${lim.min_liquidation_distance_pct}%`);
        }
        return { ...ok(`${a.market} isolated ${a.leverage}x (cap ${levCap}x)`), usdNotional: 0 };
      }

      const size = Number(a.size);
      if (!(size > 0)) return no("size must be above zero");
      const buy = a.side === "buy";
      const bid = m.book.bids[0]?.px;
      const ask = m.book.asks[0]?.px;
      const mid = bid !== undefined && ask !== undefined ? (bid + ask) / 2 : need(m.midPx, `${a.market} mid price`);
      let px: number;
      if (a.orderType === "ioc") {
        const capped = mid * (1 + ((buy ? 1 : -1) * lim.max_slippage_bps) / 10_000);
        px = a.price === undefined ? capped : buy ? Math.min(Number(a.price), capped) : Math.max(Number(a.price), capped);
      } else {
        if (a.price === undefined) return no(`${a.orderType} orders need a price`);
        px = Number(a.price);
      }
      const opposite = buy ? m.book.asks : m.book.bids;
      const crosses = opposite.length > 0 && (buy ? opposite[0].px <= px : opposite[0].px >= px);
      if (a.orderType === "alo" && crosses) return no(`post-only ${a.side} at ${px} would cross the book`);
      const band = bpsFrom(px, m.oraclePx);
      if (band > lim.price_band_bps) return no(`price ${px} is ${band.toFixed(0)} bps from oracle ${m.oraclePx}, band ${lim.price_band_bps} bps`);
      if ((a.orderType === "ioc" || crosses) && bpsFrom(px, mid) > lim.max_slippage_bps + 1e-6)
        return no(`taking limit ${px} is ${bpsFrom(px, mid).toFixed(0)} bps from mid ${mid}, slippage cap ${lim.max_slippage_bps} bps`);
      if (a.orderType !== "ioc" && acct.openOrders.length + 1 > lim.max_open_orders) return no(`${acct.openOrders.length} open orders, cap ${lim.max_open_orders}`);

      if (a.reduceOnly) {
        if (!pos || buy === pos.size > 0) return no(`reduce-only ${a.side} would not reduce the ${a.market} position (${pos?.size ?? 0})`);
        return { ...ok(`reduce-only ${a.side} ${a.size} ${a.market} at ${px}, inside the band`), usdNotional: Math.min(size, Math.abs(pos.size)) * px };
      }

      const lev = need(acct.leverage?.[a.market] ?? pos?.leverage, `${a.market} leverage`);
      if (lev > levCap) return no(`${a.market} leverage ${lev}x is above the cap ${levCap}x`, `set leverage to ${Math.floor(levCap)}x first`);
      const notional = size * px;
      if (notional > lim.max_notional_usd) return no(`order value ${usdText(notional)} is above the cap $${lim.max_notional_usd}`, `size ${(lim.max_notional_usd / px).toPrecision(4)}`);
      // A taking order eats the other side; a resting one (post-only, or a limit that does not cross) joins its own side.
      const resting = a.orderType !== "ioc" && !crosses;
      const bidSide = resting === buy;
      const depth = (bidSide ? m.book.bids : m.book.asks).filter((l) => bpsFrom(l.px, mid) <= lim.price_band_bps).reduce((s, l) => s + l.sz, 0);
      if (size > lim.max_book_depth_share * depth)
        return no(`size ${a.size} is over ${(lim.max_book_depth_share * 100).toFixed(0)}% of the ${depth} ${a.market} visible on the ${bidSide ? "bid" : "ask"} side inside ${lim.price_band_bps} bps`);

      // Count resting orders on this side as filled too, so stacked small orders cannot pass the caps one by one.
      const pending = acct.openOrders.filter((o) => o.market === a.market && o.side === a.side && !o.reduceOnly).reduce((s, o) => s + o.size, 0);
      const before = pos?.size ?? 0;
      const after = before + (buy ? 1 : -1) * (size + pending);
      const posUsd = Math.abs(after) * m.markPx;
      if (posUsd > lim.max_notional_usd) return no(`${a.market} position would be ${usdText(posUsd)}${pending > 0 ? " with resting orders" : ""}, cap $${lim.max_notional_usd}`);
      const margin = (Math.max(0, Math.abs(after) - Math.abs(before)) * px) / lev;
      if (margin > acct.availableUsd) return no(`needs ${usdText(margin)} margin, ${usdText(acct.availableUsd)} available`);
      if (Math.abs(after) > 0) {
        const sameSide = pos !== undefined && Math.sign(after) === Math.sign(before);
        const entry = !sameSide ? px : Math.abs(after) > Math.abs(before) ? (before * pos.entryPx + (after - before) * px) / after : pos.entryPx;
        const dist = isolatedLiqDistancePct(after, entry, lev, m.markPx, m.maxLeverage);
        if (dist < lim.min_liquidation_distance_pct) return no(`liquidation would be ${dist.toFixed(1)}% from mark, minimum ${lim.min_liquidation_distance_pct}%`, "lower leverage or size");
      }
      return { ...ok(`${a.side} ${a.size} ${a.market} at ${px} (${usdText(notional)}, ${lev}x isolated)`), usdNotional: notional };
    },

    async build(a, actx): Promise<Built> {
      const payload = await c.build(a, actx);
      const usdNotional = a.type === "order" && a.price !== undefined ? Number(a.size) * Number(a.price) : 0;
      const summary = a.type === "order" ? `${a.side} ${a.size} ${a.market} ${a.orderType}${a.price ? ` @ ${a.price}` : ""}${a.reduceOnly ? " reduce-only" : ""}` : a.type === "cancel" ? `cancel ${a.cloid} on ${a.market}` : `set ${a.market} leverage ${a.leverage}x`;
      return { venue: ctx.id, action: a, usdNotional, summary: `${summary} on ${ctx.label}`, payload };
    },

    simulate: (b, actx) => c.simulate(b.payload as P, actx),
    submit: (b, actx) => c.submit(b.payload as P, actx),
    reconcile: (s, b, actx) => c.reconcile(s, b.payload as P, actx),

    snapshot: () =>
      safeSnapshot(ctx, async () => {
        const acct = await checkedAccount(c);
        const positions: Position[] = [];
        let gross = 0;
        let nearest = Number.POSITIVE_INFINITY;
        for (const p of acct.positions.filter((x) => x.size !== 0)) {
          const m = await c.market(p.market);
          const mark = need(m.markPx, `${p.market} mark price`);
          const usd = p.size * mark;
          gross += Math.abs(usd);
          const dist = p.liquidationPx !== undefined ? liquidationDistancePct(mark, p.liquidationPx, p.size > 0 ? 1 : -1) : isolatedLiqDistancePct(p.size, p.entryPx, p.leverage, mark, need(m.maxLeverage, `${p.market} max leverage`));
          nearest = Math.min(nearest, dist);
          positions.push({ venue: ctx.id, kind: "perp", label: `${p.market}-PERP ${usd >= 0 ? "long" : "short"}`, asset: p.market, usd, detail: { size: p.size, entryPx: p.entryPx, markPx: mark, leverage: p.leverage } });
        }
        const leverage = acct.equityUsd > 0 ? gross / acct.equityUsd : Number.NaN;
        return { positions, equityUsd: acct.equityUsd, ...(Number.isFinite(leverage) ? { leverage } : {}), ...(Number.isFinite(nearest) ? { liquidationDistancePct: nearest } : {}) };
      }),

    riskReducing: (a) => a.type === "cancel" || (a.type === "order" && a.reduceOnly === true),
  };
}
