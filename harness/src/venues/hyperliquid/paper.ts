// Paper account: live book in, simulated fills out. Pure and deterministic given its inputs, so the same
// code serves the paper venue, the risk projection and the tests. Isolated margin only.
import { liquidationDistancePct, liquidationPrice } from "../../core/perp-math.ts";
import type { Book, Level, MarketCtx } from "./info.ts";

export type Side = "buy" | "sell";
export type Tif = "Ioc" | "Gtc" | "Alo";
/** Tier-0 perp fees from the fee schedule. */
export const FEES = { taker: 0.00045, maker: 0.00015 };
const EPS = 1e-9;

export type PerpPosition = { market: string; size: number; entryPx: number; margin: number; leverage: number; maxLeverage: number; fundingUsd: number };
export type PaperOrder = { cloid: string; market: string; side: Side; px: number; size: number; reduceOnly: boolean; leverage: number; maxLeverage: number; placedAt: number };
export type PaperFill = { cloid: string; market: string; side: Side; px: number; size: number; feeUsd: number; maker: boolean; liquidation?: boolean; t: number };
export type OrderResult = { cloid: string; status: "filled" | "resting" | "rejected"; filledSz: number; avgPx?: number; feeUsd: number; restingSz: number; error?: string };

/** Take liquidity from `levels` (asks for a buy, bids for a sell) up to `limitPx`. */
export function walkBook(levels: readonly Level[], side: Side, size: number, limitPx: number): { filled: number; avgPx: number } {
  let filled = 0;
  let notional = 0;
  for (const l of levels) {
    if (filled >= size - EPS || (side === "buy" ? l.px > limitPx : l.px < limitPx)) break;
    const take = Math.min(l.sz, size - filled);
    filled += take;
    notional += take * l.px;
  }
  return { filled, avgPx: filled > 0 ? notional / filled : Number.NaN };
}

export const bestBid = (b: Book) => b.bids[0]?.px;
export const bestAsk = (b: Book) => b.asks[0]?.px;

/**
 * Position after a fill. `cashOut` is what leaves free collateral (margin posted minus margin released minus realized PnL), fees excluded.
 * New exposure posts size × px / leverage; adds keep the position's own leverage.
 */
export function projectFill(pos: PerpPosition | undefined, f: { market: string; side: Side; size: number; px: number; leverage: number; maxLeverage: number }) {
  const signed = f.side === "buy" ? f.size : -f.size;
  const open = (size: number): PerpPosition => ({ market: f.market, size, entryPx: f.px, margin: (Math.abs(size) * f.px) / f.leverage, leverage: f.leverage, maxLeverage: f.maxLeverage, fundingUsd: 0 });
  if (!pos || Math.abs(pos.size) < EPS) {
    const p = open(signed);
    return { position: p as PerpPosition | undefined, cashOut: p.margin, realizedPnl: 0 };
  }
  if (Math.sign(pos.size) === Math.sign(signed)) {
    const size = pos.size + signed;
    const added = (f.size * f.px) / pos.leverage;
    const entryPx = (Math.abs(pos.size) * pos.entryPx + f.size * f.px) / Math.abs(size);
    return { position: { ...pos, size, entryPx, margin: pos.margin + added } as PerpPosition | undefined, cashOut: added, realizedPnl: 0 };
  }
  const closeSz = Math.min(f.size, Math.abs(pos.size));
  const realizedPnl = closeSz * (f.px - pos.entryPx) * Math.sign(pos.size);
  const released = (pos.margin * closeSz) / Math.abs(pos.size);
  const left = Math.abs(pos.size) - closeSz;
  let position: PerpPosition | undefined = left > EPS ? { ...pos, size: Math.sign(pos.size) * left, margin: pos.margin - released } : undefined;
  let cashOut = -released - realizedPnl;
  const flip = f.size - closeSz;
  if (flip > EPS) {
    position = open(Math.sign(signed) * flip);
    cashOut += position.margin;
  }
  return { position, cashOut, realizedPnl };
}

export function maintenanceMargin(p: PerpPosition, markPx: number): number {
  return (Math.abs(p.size) * markPx) / (2 * p.maxLeverage);
}

export function positionLiqPx(p: PerpPosition, markPx: number): number {
  const marginAvailable = p.margin + p.size * (markPx - p.entryPx) - maintenanceMargin(p, markPx);
  const liq = liquidationPrice({ markPx, side: p.size > 0 ? 1 : -1, size: Math.abs(p.size), marginAvailable, maxLeverage: p.maxLeverage });
  // A fully collateralised long lands on 0 give or take float noise (2e-13), which would read as "100% away".
  return Math.abs(liq) <= markPx * 1e-9 ? 0 : liq;
}

export function positionLiqDistancePct(p: PerpPosition, markPx: number): number {
  return liquidationDistancePct(markPx, positionLiqPx(p, markPx), p.size > 0 ? 1 : -1);
}

/** Venue transfer rule: margin left on an isolated position, uPnL included, must cover max(initial margin at mark, 10% of notional). Positive = short by that much. */
export function marginReleaseShortfall(p: PerpPosition, newMargin: number, lev: number, markPx: number): number {
  const notional = Math.abs(p.size) * markPx;
  return Math.max(notional / lev, 0.1 * notional) - (newMargin + p.size * (markPx - p.entryPx));
}

export type PaperAccount = ReturnType<typeof createPaperAccount>;
/** What survives a restart: money, positions, resting orders, leverage, marks and the funding clock. */
export type PaperState = {
  cash: number;
  positions: PerpPosition[];
  orders: PaperOrder[];
  leverage: [string, number][];
  marks: [string, number][];
  fundingHour: number;
  cancelAt?: number;
};

export function createPaperAccount(opts: { equityUsd: number; startedAt: number; fees?: { taker: number; maker: number }; state?: PaperState }) {
  if (!(opts.equityUsd > 0) || !Number.isFinite(opts.equityUsd)) throw new Error("paper equity must be a positive number");
  const fees = opts.fees ?? FEES;
  const st = opts.state;
  let cash = st?.cash ?? opts.equityUsd;
  const positions = new Map<string, PerpPosition>(st?.positions.map((p) => [p.market, p]));
  const orders = new Map<string, PaperOrder>(st?.orders.map((o) => [o.cloid, o]));
  const results = new Map<string, OrderResult>();
  const fills: PaperFill[] = [];
  const marks = new Map<string, number>(st?.marks);
  const leverage = new Map<string, number>(st?.leverage);
  let fundingHour = st?.fundingHour ?? Math.floor(opts.startedAt / 3_600_000);
  let cancelAt: number | undefined = st?.cancelAt;

  /** Applies one fill; false (and no change) when free collateral cannot cover the margin and fee. */
  function fill(o: { cloid: string; market: string; side: Side; size: number; px: number; leverage: number; maxLeverage: number }, maker: boolean, t: number): boolean {
    const feeUsd = o.size * o.px * (maker ? fees.maker : fees.taker);
    const p = projectFill(positions.get(o.market), o);
    if (p.cashOut + feeUsd > cash + EPS) return false;
    cash -= p.cashOut + feeUsd;
    if (p.position) positions.set(o.market, p.position);
    else positions.delete(o.market);
    fills.push({ cloid: o.cloid, market: o.market, side: o.side, px: o.px, size: o.size, feeUsd, maker, t });
    if (fills.length > 1000) fills.shift();
    return true;
  }

  /** Reduce-only orders shrink toward zero and never flip. */
  function reduceOnlySize(market: string, side: Side, size: number): number {
    const pos = positions.get(market);
    if (!pos || (side === "buy") === pos.size > 0) return 0;
    return Math.min(size, Math.abs(pos.size));
  }

  function remember(r: OrderResult): OrderResult {
    results.set(r.cloid, r);
    if (results.size > 5000) results.delete(results.keys().next().value!);
    return r;
  }
  const reject = (cloid: string, error: string) => remember({ cloid, status: "rejected", filledSz: 0, feeUsd: 0, restingSz: 0, error });

  return {
    placeOrder(o: { cloid: string; market: string; side: Side; size: number; px: number; tif: Tif; reduceOnly: boolean; leverage: number; maxLeverage: number; book: Book; t: number }): OrderResult {
      if (results.has(o.cloid)) return results.get(o.cloid)!;
      let size = o.size;
      if (o.reduceOnly) {
        size = reduceOnlySize(o.market, o.side, o.size);
        if (size <= EPS) return reject(o.cloid, "Reduce only order would increase position.");
      }
      const opposite = o.side === "buy" ? o.book.asks : o.book.bids;
      const crosses = opposite.length > 0 && (o.side === "buy" ? opposite[0].px <= o.px : opposite[0].px >= o.px);
      if (o.tif === "Alo" && crosses) return reject(o.cloid, "Post only order would have immediately matched.");
      let filledSz = 0;
      let avgPx = Number.NaN;
      if (o.tif !== "Alo" && crosses) {
        ({ filled: filledSz, avgPx } = walkBook(opposite, o.side, size, o.px));
        if (!fill({ ...o, size: filledSz, px: avgPx }, false, o.t)) return reject(o.cloid, "Insufficient margin to place order.");
      }
      if (o.tif === "Ioc" && filledSz <= EPS) return reject(o.cloid, "Order could not immediately match against any resting orders.");
      const restingSz = o.tif === "Ioc" ? 0 : size - filledSz;
      if (restingSz > EPS) orders.set(o.cloid, { cloid: o.cloid, market: o.market, side: o.side, px: o.px, size: restingSz, reduceOnly: o.reduceOnly, leverage: o.leverage, maxLeverage: o.maxLeverage, placedAt: o.t });
      return remember({
        cloid: o.cloid,
        status: restingSz > EPS ? "resting" : "filled",
        filledSz,
        feeUsd: filledSz > 0 ? filledSz * avgPx * fees.taker : 0,
        restingSz: restingSz > EPS ? restingSz : 0,
        ...(filledSz > 0 ? { avgPx } : {}),
      });
    },

    cancel(cloid: string): boolean {
      return orders.delete(cloid);
    },

    /** Isolated leverage; an open position's margin moves to entry notional / leverage. */
    setLeverage(market: string, lev: number): void {
      const pos = positions.get(market);
      if (pos) {
        const target = (Math.abs(pos.size) * pos.entryPx) / lev;
        if (target - pos.margin > cash + EPS) throw new Error("Insufficient margin to change leverage.");
        if (target < pos.margin && marginReleaseShortfall(pos, target, lev, marks.get(market) ?? pos.entryPx) > EPS) throw new Error("Insufficient margin to change leverage.");
        cash -= target - pos.margin;
        positions.set(market, { ...pos, margin: target, leverage: lev });
      }
      leverage.set(market, lev);
    },

    scheduleCancel(at: number | null): void {
      cancelAt = at ?? undefined;
    },

    /** Advance to `t`: dead-man cancel, resting fills, hourly funding, liquidations. */
    sync(s: { t: number; ctxs: Record<string, MarketCtx>; books: Record<string, Book> }): void {
      for (const [m, c] of Object.entries(s.ctxs)) marks.set(m, c.markPx);
      if (cancelAt !== undefined && s.t >= cancelAt) {
        orders.clear();
        cancelAt = undefined;
      }
      for (const o of [...orders.values()]) {
        const book = s.books[o.market];
        if (!book) continue;
        // A resting order whose price the opposite side has reached would have traded in a real book.
        const crossed = o.side === "buy" ? bestAsk(book) !== undefined && bestAsk(book)! <= o.px : bestBid(book) !== undefined && bestBid(book)! >= o.px;
        if (!crossed) continue;
        orders.delete(o.cloid);
        const size = o.reduceOnly ? reduceOnlySize(o.market, o.side, o.size) : o.size;
        const r = results.get(o.cloid);
        if (size <= EPS || !fill({ ...o, size }, true, s.t)) {
          if (r) results.set(o.cloid, { ...r, restingSz: 0, error: size <= EPS ? "reduceOnlyCanceled" : "marginCanceled" });
          continue;
        }
        if (r) {
          const filledSz = r.filledSz + size;
          const avgPx = ((r.avgPx ?? 0) * r.filledSz + size * o.px) / filledSz;
          results.set(o.cloid, { ...r, status: "filled", filledSz, avgPx, restingSz: 0, feeUsd: r.feeUsd + size * o.px * fees.maker });
        }
      }
      // Funding settles on each hour boundary crossed since the last one, at the live hourly rate.
      const hour = Math.floor(s.t / 3_600_000);
      if (hour > fundingHour) {
        for (const [m, p] of positions) {
          const c = s.ctxs[m];
          if (!c) continue;
          const pay = p.size * c.oraclePx * c.funding * (hour - fundingHour);
          positions.set(m, { ...p, margin: p.margin - pay, fundingUsd: p.fundingUsd - pay });
        }
        fundingHour = hour;
      }
      for (const [m, p] of [...positions]) {
        const c = s.ctxs[m];
        if (!c) continue;
        const equity = p.margin + p.size * (c.markPx - p.entryPx);
        if (equity > maintenanceMargin(p, c.markPx)) continue;
        // Liquidated at mark; isolated loss is capped at the posted margin.
        const size = Math.abs(p.size);
        const feeUsd = size * c.markPx * fees.taker;
        positions.delete(m);
        cash += Math.max(0, equity - feeUsd);
        fills.push({ cloid: "liquidation", market: m, side: p.size > 0 ? "sell" : "buy", px: c.markPx, size, feeUsd, maker: false, liquidation: true, t: s.t });
      }
    },

    state: (): PaperState => ({
      cash,
      positions: [...positions.values()],
      orders: [...orders.values()],
      leverage: [...leverage],
      marks: [...marks],
      fundingHour,
      ...(cancelAt !== undefined ? { cancelAt } : {}),
    }),
    result: (cloid: string) => results.get(cloid),
    position: (market: string) => positions.get(market),
    positions: () => [...positions.values()],
    orders: () => [...orders.values()],
    hasOrder: (cloid: string) => orders.has(cloid),
    fills: () => [...fills],
    leverage: (market: string) => leverage.get(market),
    cash: () => cash,
    mark: (market: string) => marks.get(market),
    equity(): number {
      let e = cash;
      for (const p of positions.values()) e += p.margin + p.size * ((marks.get(p.market) ?? p.entryPx) - p.entryPx);
      return e;
    },
  };
}
