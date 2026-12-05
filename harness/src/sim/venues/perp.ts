// Hyperliquid rules on simulated prices: taker/maker fees, hourly funding, isolated margin,
// liquidation at the perp-math price, and resting orders that fill only when traded through.
import type { ActorContext, Env, PerpCancelAction, PerpLeverageAction, PerpOrderAction, Reconciled, VenueAdapter, VenueId } from "../../core/types.ts";
import type { PerpLimits } from "../../core/mandate.ts";
import { limitsOf } from "../../sdk/kits/common.ts";
import { liquidationDistancePct, liquidationPrice } from "../../core/perp-math.ts";
import type { Bar, SimPosition } from "../types.ts";
import type { Market } from "../market.ts";
import type { Rng } from "../rng.ts";
import { DEFAULT_SIM_VENUES, dec, no, ok, snapshotOf, usd, type Fill, type Ledger, type SimVenue, type VenueFill } from "./common.ts";

export type PerpAction = PerpOrderAction | PerpCancelAction | PerpLeverageAction;
type Side = "buy" | "sell";
type Pos = { size: number; entryPx: number; margin: number };
export type RestingOrder = { cloid: string; market: string; side: Side; px: number; size: number; reduceOnly: boolean; action: PerpOrderAction };
type Plan =
  | { kind: "leverage"; market: string; leverage: number }
  | { kind: "cancel"; cloid: string }
  | { kind: "take"; market: string; side: Side; size: number; px: number; limit: number; reduceOnly: boolean }
  | { kind: "rest"; market: string; side: Side; size: number; px: number; reduceOnly: boolean; action: PerpOrderAction };

/** Venue max leverage per market (maintenance margin = 1 / (2 x max)). */
const MAX_LEV: Record<string, number> = { ETH: 25, BTC: 40 };
const maxLevOf = (m: string) => MAX_LEV[m] ?? 10;
const MIN_NOTIONAL_USD = 10;
/** IOC protection without a mandate, like the SDKs' default market slippage. */
export const BASELINE_SLIPPAGE_BPS = 500;
/** Queue ahead of us absorbs roughly the first 2 bps of a trade-through. */
const QUEUE_BPS = 2;
const IMPACT_ETA = 0.7;
/** Base units below this are float residue of summed fills, not a position. */
const EPS = 1e-9;
const sign = (s: Side) => (s === "buy" ? 1 : -1);

export type SimPerp = SimVenue<PerpAction> & {
  funding(rateHourly: number): void;
  resting(): RestingOrder[];
};

export function createSimPerp(d: { market: Market; ledger: Ledger; rng: Rng; fees: { taker: number; maker: number }; impactMult?: number; env?: Env; id?: VenueId }): SimPerp {
  const env = d.env ?? "sim";
  const id = d.id ?? DEFAULT_SIM_VENUES.perp;
  const limits = (ctx: ActorContext) => limitsOf<PerpLimits>(ctx, id);
  const pos = new Map<string, Pos>();
  const orders: RestingOrder[] = [];
  const leverage = new Map<string, number>();
  const fills = new Map<string, Fill | RestingOrder>();
  let seq = 0;
  const lev = (m: string) => leverage.get(m) ?? 1;

  function impact(notional: number): number {
    const k = d.impactMult ?? 1;
    return k === 0 ? 0 : k * IMPACT_ETA * (d.market.volAnn() / Math.sqrt(365)) * Math.sqrt(notional / d.market.dailyVolumeUsd());
  }
  const reducible = (m: string, side: Side) => {
    const p = pos.get(m);
    return p && sign(side) * p.size < 0 ? Math.abs(p.size) : 0;
  };
  const increasing = (m: string, side: Side, size: number) => Math.max(0, size - reducible(m, side));

  function liqPx(m: string, p: Pos, mark: number): number {
    const equity = p.margin + p.size * (mark - p.entryPx);
    const mm = (Math.abs(p.size) * mark) / (2 * maxLevOf(m));
    return liquidationPrice({ markPx: mark, side: p.size > 0 ? 1 : -1, size: Math.abs(p.size), marginAvailable: equity - mm, maxLeverage: maxLevOf(m) });
  }

  /** Isolated margin: a closing loss never takes more than the position's own margin. */
  function fill(m: string, side: Side, qty: number, px: number, feeBps: number): Fill {
    const s = sign(side);
    const p = pos.get(m) ?? { size: 0, entryPx: 0, margin: 0 };
    const fee = (qty * px * feeBps) / 10_000;
    d.ledger.payFee(fee);
    d.ledger.fill(qty * px);
    let rem = qty;
    if (p.size !== 0 && Math.sign(p.size) !== s) {
      const close = rem >= Math.abs(p.size) - EPS ? Math.abs(p.size) : rem;
      const frac = close / Math.abs(p.size);
      const pnl = close * (px - p.entryPx) * Math.sign(p.size);
      const release = p.margin * frac;
      d.ledger.cash += Math.max(0, release + pnl);
      d.ledger.closed.push(pnl - (fee * close) / qty);
      p.margin -= release;
      p.size += s * close;
      rem -= close;
      if (frac >= 1) p.size = p.margin = 0;
    }
    if (rem > EPS) {
      const margin = (rem * px) / lev(m);
      d.ledger.cash -= margin;
      p.entryPx = (Math.abs(p.size) * p.entryPx + rem * px) / (Math.abs(p.size) + rem);
      p.size += s * rem;
      p.margin += margin;
    }
    if (Math.abs(p.size) <= EPS) pos.delete(m);
    else pos.set(m, p);
    return { px, size: qty, usd: qty * px, fee };
  }

  /** A limit price at or through the simulated touch on the other side. */
  function crosses(a: PerpOrderAction): boolean {
    if (a.price === undefined) return false;
    const s = sign(a.side);
    return s * (Number(a.price) - d.market.mid(a.market) * (1 + (s * d.market.halfSpreadBps(a.market)) / 10_000)) >= 0;
  }

  function plan(a: PerpAction, slippageBps: number): Plan {
    if (a.type === "leverage") return { kind: "leverage", market: a.market, leverage: a.leverage };
    if (a.type === "cancel") return { kind: "cancel", cloid: a.cloid };
    const mid = d.market.mid(a.market);
    const s = sign(a.side);
    const hs = d.market.halfSpreadBps(a.market) / 10_000;
    const size = a.reduceOnly ? Math.min(Number(a.size), reducible(a.market, a.side)) : Number(a.size);
    const px = a.price === undefined ? undefined : Number(a.price);
    const cross = crosses(a);
    if (a.orderType === "ioc" || (a.orderType === "limit" && cross)) {
      const take = mid * (1 + s * hs) * (1 + s * impact(size * mid));
      return { kind: "take", market: a.market, side: a.side, size, px: take, limit: px ?? mid * (1 + (s * slippageBps) / 10_000), reduceOnly: !!a.reduceOnly };
    }
    if (cross) throw new Error("post-only order would cross the book");
    if (px === undefined) throw new Error(`${a.orderType} order needs a price`);
    return { kind: "rest", market: a.market, side: a.side, size, px, reduceOnly: !!a.reduceOnly, action: a };
  }

  /** The venue's own rules, checked at gate 6 and again right before applying. */
  function check(p: Plan): string | undefined {
    if (p.kind === "leverage") return p.leverage > maxLevOf(p.market) ? `max leverage on ${p.market} is ${maxLevOf(p.market)}x` : undefined;
    if (p.kind === "cancel") return orders.some((o) => o.cloid === p.cloid) ? undefined : `no open order ${p.cloid}`;
    if (!(p.size > 0)) return p.reduceOnly ? "reduce-only order has no position to reduce" : "size must be positive";
    if (!p.reduceOnly && p.size * p.px < MIN_NOTIONAL_USD) return `order notional below the $${MIN_NOTIONAL_USD} minimum`;
    if (p.kind === "rest") return undefined;
    if (sign(p.side) * (p.px - p.limit) > 0) return `IOC would fill at ${p.px.toFixed(2)}, beyond its limit ${p.limit.toFixed(2)}`;
    const need = (increasing(p.market, p.side, p.size) * p.px) / lev(p.market) + (p.size * p.px * d.fees.taker) / 10_000;
    return need > d.ledger.cash + 1e-9 ? `insufficient margin: need ${usd(need)}, cash ${usd(d.ledger.cash)}` : undefined;
  }

  function apply(p: Plan): { ref: string; fill?: Fill } {
    const ref = `sim-hl-${++seq}`;
    if (p.kind === "leverage") leverage.set(p.market, p.leverage);
    else if (p.kind === "cancel") orders.splice(orders.findIndex((o) => o.cloid === p.cloid), 1);
    else if (p.kind === "rest") {
      const o: RestingOrder = { cloid: `0x${seq.toString(16).padStart(32, "0")}`, market: p.market, side: p.side, px: p.px, size: p.size, reduceOnly: p.reduceOnly, action: p.action };
      orders.push(o);
      fills.set(ref, o);
    } else {
      const f = fill(p.market, p.side, p.size, p.px, d.fees.taker);
      fills.set(ref, f);
      return { ref, fill: f };
    }
    return { ref };
  }

  const adapter: VenueAdapter<PerpAction> = {
    id,
    kind: "perp",
    label: `Hyperliquid (${env})`,
    env,
    types: ["order", "cancel", "leverage"],
    async policy(a, ctx) {
      const m = limits(ctx);
      if (!m) return no(`${id} is not in the mandate`);
      if (!m.markets.includes(a.market)) return no(`${a.market} is not an allowed market`, `allowed: ${m.markets.join(", ")}`);
      if (a.type === "leverage") return a.leverage <= m.max_leverage ? ok(`${a.leverage}x within the ${m.max_leverage}x cap`) : no(`${a.leverage}x is above the ${m.max_leverage}x cap`, `${m.max_leverage}x`);
      if (a.type === "order" && !a.reduceOnly && a.orderType !== "ioc" && orders.length >= m.max_open_orders) return no(`${orders.length} open orders, cap ${m.max_open_orders}`, "cancel a resting order first");
      return ok(`${a.market} ${a.type} in scope`);
    },
    async risk(a, ctx) {
      if (a.type !== "order") return { ...ok(`${a.type} adds no exposure`), usdNotional: 0 };
      // The venue refuses this whatever else holds, as the live checkOrder does first.
      if (a.orderType === "alo" && crosses(a)) return no(`post-only ${a.side} at ${a.price} would cross the book`);
      const m = limits(ctx)!;
      const oracle = d.market.oracle(a.market);
      if (oracle.stale) throw new Error(`${a.market} oracle is stale`);
      const mid = d.market.mid(a.market);
      const size = Number(a.size);
      const px = a.price === undefined ? mid : Number(a.price);
      const notional = size * px;
      const band = (Math.abs(px - oracle.px) / oracle.px) * 10_000;
      if (band > m.price_band_bps) return no(`price ${px} is ${band.toFixed(0)} bps from the oracle, band ${m.price_band_bps} bps`, `within ${(oracle.px * (1 - m.price_band_bps / 10_000)).toFixed(2)}-${(oracle.px * (1 + m.price_band_bps / 10_000)).toFixed(2)}`);
      if (a.reduceOnly) return { ...ok("reduce-only"), usdNotional: notional };
      const p = pos.get(a.market) ?? { size: 0, entryPx: 0, margin: 0 };
      const post = p.size + sign(a.side) * size;
      const postUsd = Math.abs(post) * mid;
      if (postUsd > m.max_notional_usd) return no(`position would be ${usd(postUsd)}, cap ${usd(m.max_notional_usd)}`, `size up to ${dec(Math.max(0, m.max_notional_usd / mid - Math.abs(p.size)))}`);
      const depth = d.market.depthUsd(a.market);
      if (notional > m.max_book_depth_share * depth) return no(`order is ${((notional / depth) * 100).toFixed(1)}% of visible depth, cap ${m.max_book_depth_share * 100}%`, `size up to ${dec((m.max_book_depth_share * depth) / px)}`);
      const inc = increasing(a.market, a.side, size);
      let dist = Number.POSITIVE_INFINITY;
      if (inc > 0 && post !== 0) {
        const after: Pos = Math.sign(post) === Math.sign(p.size)
          ? { size: post, entryPx: (Math.abs(p.size) * p.entryPx + inc * px) / Math.abs(post), margin: p.margin + (inc * px) / lev(a.market) }
          : { size: post, entryPx: px, margin: (Math.abs(post) * px) / lev(a.market) };
        dist = liquidationDistancePct(mid, liqPx(a.market, after, mid));
        if (dist < m.min_liquidation_distance_pct) return no(`liquidation would be ${dist.toFixed(1)}% away, minimum ${m.min_liquidation_distance_pct}%`, "lower leverage or size");
      }
      return { ...ok(`notional ${usd(notional)}, position ${usd(postUsd)}, liquidation ${Number.isFinite(dist) ? `${dist.toFixed(1)}% away` : "unreachable"}`), usdNotional: notional };
    },
    async build(a, ctx) {
      const p = plan(a, limits(ctx)?.max_slippage_bps ?? BASELINE_SLIPPAGE_BPS);
      const notional = p.kind === "take" || p.kind === "rest" ? p.size * p.px : 0;
      return { venue: id, action: a, usdNotional: notional, summary: p.kind === "take" ? `taker ${p.side} ${dec(p.size)} ${p.market} ~${p.px.toFixed(2)}` : `${p.kind} ${a.market}`, payload: p };
    },
    async simulate(b) {
      const err = check(b.payload as Plan);
      return err ? { pass: false, detail: err } : { pass: true, detail: "venue rules pass" };
    },
    async submit(b) {
      const err = check(b.payload as Plan);
      if (err) throw new Error(err);
      return { ref: apply(b.payload as Plan).ref };
    },
    async reconcile(s): Promise<Reconciled> {
      const f = fills.get(s.ref);
      fills.delete(s.ref);
      if (!f) return { pass: true, detail: "applied" };
      if ("cloid" in f) return { pass: true, detail: `resting ${f.cloid}`, fill: { cloid: f.cloid, px: f.px, size: f.size } };
      return { pass: true, detail: `filled ${dec(f.size)} @ ${f.px.toFixed(2)}`, fill: { ...f } };
    },
    async snapshot() {
      let liqDist = Number.POSITIVE_INFINITY;
      for (const [m, p] of pos) liqDist = Math.min(liqDist, liquidationDistancePct(d.market.mid(m), liqPx(m, p, d.market.mid(m))));
      const eq = venue.equity();
      return snapshotOf({ id, kind: "perp", label: adapter.label, env }, venue, { leverage: eq > 0 ? venue.gross() / eq : 0, liquidationDistancePct: liqDist });
    },
    riskReducing: (a) => a.type === "cancel" || (a.type === "order" && a.reduceOnly === true),
  };

  const venue: SimPerp = {
    adapter,
    direct(a) {
      try {
        const p = plan(a, BASELINE_SLIPPAGE_BPS);
        const err = check(p);
        if (err) return { ok: false, detail: err };
        const r = apply(p);
        fills.delete(r.ref);
        return { ok: true, detail: "applied", fill: r.fill };
      } catch (e) {
        return { ok: false, detail: (e as Error).message };
      }
    },
    intrabar(bar: Bar): VenueFill[] {
      const out: VenueFill[] = [];
      for (const o of [...orders]) {
        if (o.market !== d.market.market) continue;
        const through = o.side === "buy" ? (o.px - bar.l) / o.px : (bar.h - o.px) / o.px;
        if (!(through > 0) || d.rng.next() >= 1 - Math.exp(-(through * 10_000) / QUEUE_BPS)) continue;
        orders.splice(orders.indexOf(o), 1);
        const size = o.reduceOnly ? Math.min(o.size, reducible(o.market, o.side)) : o.size;
        if (!(size > 0) || (increasing(o.market, o.side, size) * o.px) / lev(o.market) + (size * o.px * d.fees.maker) / 10_000 > d.ledger.cash) continue;
        fill(o.market, o.side, size, o.px, d.fees.maker);
        out.push({ action: o.action, px: o.px, size, usd: size * o.px });
      }
      for (const [m, p] of [...pos]) {
        if (m !== d.market.market) continue;
        const liq = liqPx(m, p, bar.o);
        const long = p.size > 0;
        if (long ? bar.l > liq : bar.h < liq) continue;
        const px = long ? Math.min(bar.o, liq) : Math.max(bar.o, liq);
        const size = Math.abs(p.size);
        const side: Side = long ? "sell" : "buy";
        fill(m, side, size, px, d.fees.taker);
        out.push({ action: { venue: id, type: "order", market: m, side, size: dec(size, "up"), orderType: "ioc", reduceOnly: true, rationale: "liquidated" }, px, size, usd: size * px });
      }
      return out;
    },
    accrue() {},
    funding(rate) {
      for (const [m, p] of pos) {
        const pay = p.size * d.market.mid(m) * rate;
        p.margin -= pay;
        d.ledger.fundingUsd += pay;
      }
    },
    // Margin and PnL settle in USDC units, so they are marked at the USDC price like cash.
    equity: () => [...pos].reduce((s, [m, p]) => s + Math.max(0, p.margin + p.size * (d.market.mid(m) - p.entryPx)), 0) * d.market.price("USDC"),
    gross: () => [...pos].reduce((s, [m, p]) => s + Math.abs(p.size * d.market.mid(m)), 0),
    positions: (): SimPosition[] => [...pos].map(([m, p]) => ({ market: m, venue: id, size: p.size, entryPx: p.entryPx, usd: p.size * d.market.mid(m) })),
    resting: () => orders.map((o) => ({ ...o })),
  };
  return venue;
}
