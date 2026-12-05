import type { Bar, SimPosition } from "../types.ts";
import type { Action, Env, Position, VenueAdapter, VenueId, VenueKind, VenueSnapshot } from "../../core/types.ts";
import { baseOf } from "../market.ts";

/** Venue ids the simulated venues trade under unless a run names others. */
export const DEFAULT_SIM_VENUES: Readonly<Record<VenueKind, VenueId>> = { perp: "hyperliquid", spot: "uniswap-v4", lending: "aave-v3" };

/** The account shared by every sim venue of one run: USDC cash in units (marked at the USDC price) plus a token wallet (WETH, WBTC) with cost basis. */
export class Ledger {
  cash: number;
  readonly tokens = new Map<string, { qty: number; cost: number }>();
  feesUsd = 0;
  /** Positive = paid. */
  fundingUsd = 0;
  /** LP fee income, and the LVR estimate it is measured against. */
  lpFeesUsd = 0;
  lvrUsd = 0;
  turnoverUsd = 0;
  fills = 0;
  /** Realised PnL of each closing fill, net of its fee, for win rate and profit factor. */
  closed: number[] = [];
  constructor(cash: number) {
    this.cash = cash;
  }
  /** A fee taken from cash. */
  payFee(usd: number): void {
    this.cash -= usd;
    this.feesUsd += usd;
  }
  fill(notionalUsd: number): void {
    this.turnoverUsd += Math.abs(notionalUsd);
    this.fills++;
  }
  balance(token: string): number {
    return this.tokens.get(token)?.qty ?? 0;
  }
  addToken(token: string, qty: number, costUsd: number): void {
    const t = this.tokens.get(token) ?? { qty: 0, cost: 0 };
    t.qty += qty;
    t.cost += costUsd;
    this.tokens.set(token, t);
  }
  /** Removes tokens and returns the cost basis they carried. */
  takeToken(token: string, qty: number): number {
    const t = this.tokens.get(token);
    if (!t || t.qty < qty - 1e-12) throw new Error(`insufficient ${token}: have ${t?.qty ?? 0}`);
    const cost = t.cost * Math.min(1, qty / t.qty);
    t.qty -= qty;
    t.cost -= cost;
    if (t.qty <= 1e-12) this.tokens.delete(token);
    return cost;
  }
}

/** A fill the venue produced on its own (resting order, liquidation), reported to the trade log. */
export type VenueFill = { action: Action; px: number; size: number; usd: number };
export type Fill = { px: number; size: number; usd: number; fee: number };

export interface SimVenue<A extends Action = Action> {
  adapter: VenueAdapter<A>;
  /** Baseline path: the venue's own rules only, no mandate. */
  direct(a: A): { ok: boolean; detail: string; fill?: Fill };
  /** Bar close, before the mid moves to the close: resting fills, liquidations. */
  intrabar(bar: Bar): VenueFill[];
  /** Bar close, after the mid moved: interest and LP fees. */
  accrue(dtMs: number): void;
  equity(): number;
  /** USD exposure to non-stable assets, every position counted in absolute value. */
  gross(): number;
  positions(): SimPosition[];
}

/** Decimal string the schema accepts: no exponent, at most 12 decimals, rounded in the stated direction. */
export function dec(x: number, mode: "up" | "down" = "down"): string {
  const f = 1e12;
  const v = mode === "up" ? Math.ceil(x * f - 1e-6) / f : Math.floor(x * f + 1e-6) / f;
  return v.toFixed(12).replace(/\.?0+$/, "") || "0";
}

export const ok = (detail: string) => ({ pass: true as const, detail });
export const no = (detail: string, nearest?: string) => ({ pass: false as const, detail, ...(nearest ? { nearest } : {}) });
export const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

export function snapshotOf(a: { id: VenueSnapshot["venue"]; kind: Position["kind"]; label: string; env: Env }, v: SimVenue, extra: Partial<VenueSnapshot> = {}): VenueSnapshot {
  return {
    venue: a.id,
    env: a.env,
    label: a.label,
    positions: v.positions().map((p) => ({ venue: a.id, kind: a.kind, label: `${p.market} ${p.size.toPrecision(6)}`, asset: baseOf(p.market), usd: p.usd, detail: { size: p.size, entryPx: p.entryPx } })),
    equityUsd: v.equity(),
    ...extra,
  };
}
