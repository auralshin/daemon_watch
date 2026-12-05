// Pure portfolio derivations: parse each venue's loose `detail` record once into typed rows.
// Non-finite numbers arrive as JSON null (Infinity health factor, unknown liquidation price), so every field is number | null.
import type { ExposureRow, MandateView, Portfolio, VenueId, VenueInfo, VenueSnapshot } from "../../api/types.ts";
import { blockOf, venuesOf } from "../../lib/venues.ts";

export const num = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
const decimal = (v: unknown): string | null => (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null);

// Mirrors core/portfolio.ts: cash, not exposure.
const STABLE = new Set(["USD", "USDC", "USDT", "DAI"]);
export const isStable = (asset: string) => STABLE.has(asset);

export const venueOf = (pf: Portfolio | null, id: VenueId): VenueSnapshot | undefined => pf?.venues.find((v) => v.venue === id);

// ---------- Spot ----------
export type SpotRow = { symbol: string; qty: string | null; usd: number; navShare: number | null };
export function parseSpot(s: VenueSnapshot, navUsd: number): SpotRow[] {
  return s.positions
    .filter((p) => p.kind === "spot" && p.detail.lp !== true)
    .map((p) => ({ symbol: p.label, qty: decimal(p.detail.qty), usd: p.usd, navShare: navUsd > 0 ? (p.usd / navUsd) * 100 : null }))
    .sort((a, b) => b.usd - a.usd);
}

// ---------- Lending ----------
export type LendingLeg = { symbol: string; amount: string | null; usd: number; priceUsd: number | null; collateral: boolean | null };
export type LendingView = {
  supplies: LendingLeg[];
  borrows: LendingLeg[];
  collateralUsd: number;
  debtUsd: number;
  /** Infinity when there is no debt. */
  healthFactor: number;
  /** Fall in collateral value (debt constant) that takes HF to 1; null without debt. */
  liqDropPct: number | null;
};
/** Only for a venue without `error`: an errored snapshot has no health factor and must not read as ∞. */
export function parseLending(s: VenueSnapshot): LendingView {
  const supplies: LendingLeg[] = [];
  const borrows: LendingLeg[] = [];
  for (const p of s.positions) {
    if (p.kind !== "lending") continue;
    const leg = { symbol: p.label.split(" ")[0] || p.asset, amount: decimal(p.detail.amount), usd: Math.abs(p.usd), priceUsd: num(p.detail.priceUsd), collateral: typeof p.detail.collateral === "boolean" ? p.detail.collateral : null };
    (p.usd < 0 ? borrows : supplies).push(leg);
  }
  const debtUsd = borrows.reduce((t, b) => t + b.usd, 0);
  const raw = num(s.healthFactor);
  // On-chain "no debt" is max uint (a huge finite number) or Infinity serialised as null.
  const healthFactor = raw === null || raw > 1e6 || debtUsd === 0 ? Infinity : raw;
  return {
    supplies: supplies.sort((a, b) => b.usd - a.usd),
    borrows: borrows.sort((a, b) => b.usd - a.usd),
    collateralUsd: supplies.reduce((t, x) => t + x.usd, 0),
    debtUsd,
    healthFactor,
    liqDropPct: Number.isFinite(healthFactor) ? (healthFactor <= 1 ? 0 : (1 - 1 / healthFactor) * 100) : null,
  };
}

// ---------- Perps ----------
export type PerpRow = {
  market: string;
  side: "long" | "short";
  size: number | null;
  notionalUsd: number;
  entryPx: number | null;
  markPx: number | null;
  /** null when unknown or out of reach (the venue reports a price at or below zero). */
  liqPx: number | null;
  /** |mark − liq| / mark in percent; null when either price is unknown. */
  liqDistancePct: number | null;
  leverage: number | null;
  marginUsd: number | null;
  upnlUsd: number | null;
  /** Accrued funding: positive received, negative paid (paper account only). */
  fundingUsd: number | null;
  marginMode: string | null;
};
/** Decimals for one market's prices, from the entry price so they line up and do not change from tick to tick. */
export const pxDecimals = (entryPx: number | null): number => (entryPx === null || Math.abs(entryPx) >= 1 ? 2 : Math.abs(entryPx) >= 0.01 ? 4 : 6);

export function parsePerps(s: VenueSnapshot): PerpRow[] {
  return s.positions
    .filter((p) => p.kind === "perp")
    .map((p) => {
      const d = p.detail;
      const markPx = num(d.markPx);
      const liq = num(d.liquidationPx);
      const liqPx = liq !== null && liq > 0 ? liq : null;
      const liqDistancePct = markPx !== null && markPx > 0 && liqPx !== null ? (Math.abs(markPx - liqPx) / markPx) * 100 : null;
      return {
        market: p.asset,
        side: p.usd < 0 ? ("short" as const) : ("long" as const),
        size: num(d.size),
        notionalUsd: Math.abs(p.usd),
        entryPx: num(d.entryPx),
        markPx,
        liqPx,
        liqDistancePct,
        leverage: num(d.leverage),
        marginUsd: num(d.marginUsd),
        upnlUsd: num(d.unrealizedPnlUsd),
        fundingUsd: num(d.fundingUsd),
        marginMode: typeof d.marginMode === "string" ? d.marginMode : null,
      };
    })
    .sort((a, b) => b.notionalUsd - a.notionalUsd);
}

// ---------- Exposure ----------
export type ExpKind = "spot" | "lending" | "perp" | "lp";
export const EXP_KINDS: readonly ExpKind[] = ["spot", "lending", "perp", "lp"];
export type ExpSeg = { kind: ExpKind; usd: number; /** percent of one half of the bar */ width: number };
export type ExpBar = { asset: string; netUsd: number; stable: boolean; long: ExpSeg[]; short: ExpSeg[]; /** signed percent of one half */ netAt: number };

const KEY: Record<ExpKind, keyof ExposureRow> = { spot: "spotUsd", lending: "lendingUsd", perp: "perpUsd", lp: "lpUsd" };

/** Diverging stacked bars on one shared scale: the widest side of any asset fills its half. */
export function exposureBars(rows: readonly ExposureRow[]): ExpBar[] {
  const sides = rows.map((r) => {
    const vals = EXP_KINDS.map((k) => ({ kind: k, usd: Number(r[KEY[k]]) || 0 }));
    return { r, pos: vals.filter((v) => v.usd > 0), neg: vals.filter((v) => v.usd < 0) };
  });
  const scale = Math.max(0, ...sides.map((s) => Math.max(s.pos.reduce((t, v) => t + v.usd, 0), -s.neg.reduce((t, v) => t + v.usd, 0))));
  const pct = (usd: number) => (scale > 0 ? (Math.abs(usd) / scale) * 100 : 0);
  return sides.map(({ r, pos, neg }) => ({
    asset: r.asset,
    netUsd: r.netUsd,
    stable: isStable(r.asset),
    long: pos.map((v) => ({ ...v, width: pct(v.usd) })),
    short: neg.map((v) => ({ ...v, width: pct(v.usd) })),
    netAt: scale > 0 ? Math.max(-100, Math.min(100, (r.netUsd / scale) * 100)) : 0,
  }));
}

/** The short half is drawn only when some asset is net short; otherwise the bars start at the left edge. */
export const twoSided = (bars: readonly ExpBar[]): boolean => bars.some((b) => b.netUsd < 0);

// ---------- KPIs and risk ----------
export type Kpis = { netDirectionalUsd: number; netPctNav: number | null; grossLeverage: number | null; venuesUp: number; venuesTotal: number; partial: VenueSnapshot[] };
export function kpis(pf: Portfolio): Kpis {
  const netDirectionalUsd = pf.exposure.filter((r) => !isStable(r.asset)).reduce((t, r) => t + r.netUsd, 0);
  const partial = pf.venues.filter((v) => v.error);
  return {
    netDirectionalUsd,
    netPctNav: pf.navUsd > 0 ? (netDirectionalUsd / pf.navUsd) * 100 : null,
    grossLeverage: pf.navUsd > 0 ? pf.grossExposureUsd / pf.navUsd : null,
    venuesUp: pf.venues.length - partial.length,
    venuesTotal: pf.venues.length,
    partial,
  };
}

export type Risk = {
  /** null with `unknown` when a lending venue errored; Infinity when no lending debt anywhere. */
  minHf: number | null;
  hfUnknown: boolean;
  hfFloor: number | null;
  nearestLiqPct: number | null;
  /** A venue is not reporting, so the nearest liquidation may be missing from `nearestLiqPct`. */
  liqPartial: boolean;
  liqFloorPct: number | null;
  drawdownPct: number;
  drawdownMax: number;
  breaker: Portfolio["risk"]["breaker"];
  grossUsd: number;
  grossMax: number;
};
export function riskView(pf: Portfolio, m: Pick<MandateView, "portfolio" | "venues"> | null, venues: readonly VenueInfo[]): Risk {
  const lendingIds = venuesOf(venues, "lending").map((v) => v.id);
  const hfUnknown = pf.venues.some((v) => lendingIds.includes(v.venue) && v.error);
  const defined = (x: number | undefined): x is number => x !== undefined;
  const floors = lendingIds.map((id) => blockOf(m, id, "lending")?.limits.min_health_factor).filter(defined);
  const liqFloors = venuesOf(venues, "perp").map((v) => blockOf(m, v.id, "perp")?.limits.min_liquidation_distance_pct).filter(defined);
  const minHf = hfUnknown ? null : (num(pf.risk.minHealthFactor) ?? Infinity);
  return {
    minHf: minHf !== null && minHf > 1e6 ? Infinity : minHf,
    hfUnknown,
    hfFloor: floors.length ? Math.max(...floors) : null,
    nearestLiqPct: num(pf.risk.nearestLiquidationPct),
    liqPartial: pf.venues.some((v) => v.error),
    liqFloorPct: liqFloors.length ? Math.max(...liqFloors) : null,
    drawdownPct: num(pf.risk.drawdown24hPct) ?? 0,
    drawdownMax: m?.portfolio.max_drawdown_24h_pct ?? 0,
    breaker: pf.risk.breaker,
    grossUsd: pf.grossExposureUsd,
    grossMax: m?.portfolio.max_gross_exposure_usd ?? 0,
  };
}

/** Tone for a value that must stay above a floor: down below it, warn within 25% above it. */
export function floorTone(value: number | null, floor: number | null): "up" | "warn" | "down" | "neutral" {
  if (value === null || floor === null) return "neutral";
  if (value < floor) return "down";
  return value < floor * 1.25 ? "warn" : "up";
}

// ---------- NAV samples (no history endpoint yet) ----------
export type NavPoint = { t: number; v: number };
/** Appends a complete portfolio's NAV, deduped and ordered by `asOf`; a partial NAV would read as a loss. */
export function pushSample(buf: readonly NavPoint[], pf: Pick<Portfolio, "asOf" | "navUsd" | "venues">, cap = 720): readonly NavPoint[] {
  if (pf.venues.some((v) => v.error) || !Number.isFinite(pf.navUsd) || !Number.isFinite(pf.asOf)) return buf;
  const last = buf.at(-1);
  if (last && pf.asOf <= last.t) return buf;
  const next = [...buf, { t: pf.asOf, v: pf.navUsd }];
  return next.length > cap ? next.slice(next.length - cap) : next;
}
