// Installed venues come from /api/state: their kind picks the ticket form, the portfolio card and the mandate rows.
import type { LendingLimits, PerpLimits, SpotLimits } from "@harness/core/mandate.ts";
import type { MandateView, VenueId, VenueInfo, VenueKind, VenueUsed } from "../api/types.ts";

export type KindLimits = { spot: SpotLimits; lending: LendingLimits; perp: PerpLimits };
export type Block<K extends VenueKind> = { limits: KindLimits[K]; used: VenueUsed };

const syms = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === "string");
const nums = (b: Record<string, unknown>, keys: string[]) => keys.every((k) => typeof b[k] === "number" && Number.isFinite(b[k]));
// A plugin may ship its own limits schema, so a block is typed only when it carries its kind's standard fields.
const FITS: Record<VenueKind, (b: Record<string, unknown>) => boolean> = {
  spot: (b) => Array.isArray(b.pairs) && b.pairs.every((p) => syms(p) && (p as unknown[]).length === 2) && nums(b, ["max_trade_usd", "max_slippage_bps", "max_price_deviation_vs_oracle_bps"]),
  lending: (b) => syms(b.supply) && syms(b.borrow) && nums(b, ["min_health_factor", "max_borrow_usd", "max_trade_usd"]),
  perp: (b) => syms(b.markets) && nums(b, ["max_leverage", "max_notional_usd", "price_band_bps", "max_slippage_bps", "min_liquidation_distance_pct", "max_open_orders", "max_book_depth_share"]),
};

/** The mandate block of venue `id`, typed as `kind`'s standard limits; undefined when absent or non-standard. */
export function blockOf<K extends VenueKind>(m: Pick<MandateView, "venues"> | null | undefined, id: VenueId, kind: K): Block<K> | undefined {
  const b = m && Object.hasOwn(m.venues, id) ? m.venues[id] : undefined;
  return b && b.limits && typeof b.limits === "object" && FITS[kind](b.limits) ? (b as unknown as Block<K>) : undefined;
}

export const venuesOf = (venues: readonly VenueInfo[] | undefined, kind: VenueKind): VenueInfo[] => (venues ?? []).filter((v) => v.kind === kind);
export const kindOf = (venues: readonly VenueInfo[] | undefined, id: VenueId): VenueKind | undefined => venues?.find((v) => v.id === id)?.kind;

/** Label without a trailing parenthetical, for tabs and pills: "Hyperliquid (paper, mainnet data)" → "Hyperliquid". */
export const shortLabel = (label: string): string => label.replace(/\s*\([^)]*\)$/, "") || label;
/** Short label, or the full one when another installed venue shares the short form ("Compound v3 (USDC)"). */
export const venueName = (venues: readonly VenueInfo[] | undefined, id: VenueId): string => {
  const v = venues?.find((x) => x.id === id);
  if (!v) return id;
  const s = shortLabel(v.label);
  return venues!.some((x) => x.id !== id && shortLabel(x.label) === s) ? v.label : s;
};

// Where a built-in adapter or our guard contracts enforce a limit, when that differs from the kit default.
const ENFORCED: Record<VenueId, Record<string, string[]>> = {
  "uniswap-v4": { trade: ["gate 4", "GuardHook"], slip: ["gate 5 minOut", "GuardedRouter"], dev: ["gate 6", "GuardHook"] },
  "aave-v3": { hf: ["gate 4", "gate 6", "HealthFactorCheck"] },
  "aave-v4": { hf: ["gate 4", "gate 6", "HealthFactorCheck"] },
  hyperliquid: { lev: ["gate 4", "venue leverage"] },
};
export const enforcedAt = (id: VenueId, limit: string, kitDefault: string[]): string[] =>
  Object.hasOwn(ENFORCED, id) && Object.hasOwn(ENFORCED[id], limit) ? ENFORCED[id][limit] : kitDefault;

/** The built-in pool behind our GuardHook and GuardedRouter (state.contracts hook, router). */
export const GUARDED_POOL: VenueId = "uniswap-v4";
/** Chart, book and funding come from Hyperliquid's public API; funding columns apply only to that venue. */
export const MARKET_DATA_VENUE: VenueId = "hyperliquid";
