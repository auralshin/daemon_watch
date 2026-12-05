// One portfolio across venues: NAV, gross exposure, per-asset netting, liquidation distance and the 24h drawdown
// breaker. Liquidation numbers come from each venue's own oracle and maths; nothing here re-prices them.
import { join } from "node:path";
import type { Mandate } from "./mandate.ts";
import type { AdapterRegistry } from "./pipeline.ts";
import { appendJsonl, loadJsonl } from "./persist.ts";
import type { Clock, ExposureRow, Portfolio, VenueSnapshot } from "./types.ts";

export type NavSample = { t: number; nav: number };

const DAY_MS = 86_400_000;
/** The breaker warns from this share of max_drawdown_24h_pct; the simulator uses the same ratio. */
export const BREAKER_WARN_RATIO = 0.75;
const ALIAS: Record<string, string> = { WETH: "ETH", WBTC: "BTC" };
// Cash, not exposure: holding USDC adds nothing to gross exposure.
const STABLE = new Set(["USD", "USDC", "USDT", "DAI"]);

export const netAsset = (symbol: string) => ALIAS[symbol] ?? symbol;
/** What gross exposure leaves out; adapters use it to report exposureDeltaUsd consistently. */
export const isStable = (symbol: string) => STABLE.has(netAsset(symbol));

const venueNav = (v: VenueSnapshot) => v.equityUsd ?? v.positions.reduce((s, p) => s + p.usd, 0);

/** Percent fall in collateral value that brings a health factor to 1 (debt held constant). */
const lendingDistancePct = (hf: number) => (hf <= 1 ? 0 : (1 - 1 / hf) * 100);

function drawdownPct(history: readonly NavSample[], nav: number, now: number): number {
  const peak = history.filter((s) => now - s.t <= DAY_MS).reduce((m, s) => Math.max(m, s.nav), nav);
  return peak <= 0 ? 0 : Math.max(0, ((peak - nav) / peak) * 100);
}

const isNum = (x: unknown): x is number => typeof x === "number";
function invalidField(v: VenueSnapshot): string | undefined {
  if (!Array.isArray(v.positions)) return "positions";
  const i = v.positions.findIndex((p) => !Number.isFinite(p?.usd));
  if (i >= 0) return `positions[${i}].usd`;
  if (v.equityUsd !== undefined && !Number.isFinite(v.equityUsd)) return "equityUsd";
  // Infinity is a real health factor (no debt) and distance (unreachable); NaN or a negative is not.
  for (const k of ["healthFactor", "leverage", "liquidationDistancePct"] as const) if (v[k] !== undefined && !(isNum(v[k]) && v[k] >= 0)) return k;
  return undefined;
}

/** A NaN would read as zero risk and disable every cap, so a snapshot with a bad number counts as a venue error. */
export function checkedSnapshot(v: VenueSnapshot): VenueSnapshot {
  const bad = v.error ? undefined : invalidField(v);
  return bad ? { venue: v.venue, env: v.env, label: v.label, positions: [], error: `${v.venue} reported an invalid ${bad}` } : v;
}
const isSample = (x: unknown): x is NavSample => !!x && typeof x === "object" && Number.isFinite((x as NavSample).t) && Number.isFinite((x as NavSample).nav);

/** Pure: the portfolio from venue snapshots and the NAV history. Errored venues are listed but not summed. */
export function computePortfolio(snapshots: readonly VenueSnapshot[], history: readonly NavSample[], mandate: Mandate, now: number): Portfolio {
  const venues = snapshots.map(checkedSnapshot);
  const ok = venues.filter((v) => !v.error);
  const navUsd = ok.reduce((s, v) => s + venueNav(v), 0);
  const rows = new Map<string, ExposureRow>();
  let grossExposureUsd = 0;
  for (const p of ok.flatMap((v) => v.positions)) {
    const asset = netAsset(p.asset);
    const row = rows.get(asset) ?? { asset, spotUsd: 0, lendingUsd: 0, perpUsd: 0, lpUsd: 0, netUsd: 0 };
    if (p.detail.lp === true) row.lpUsd += p.usd;
    else if (p.kind === "lending") row.lendingUsd += p.usd;
    else if (p.kind === "perp") row.perpUsd += p.usd;
    else row.spotUsd += p.usd;
    row.netUsd += p.usd;
    rows.set(asset, row);
    if (!isStable(asset)) grossExposureUsd += Math.abs(p.usd);
  }

  const hfs = ok.map((v) => v.healthFactor).filter((h): h is number => h !== undefined && Number.isFinite(h));
  const distances = ok
    .map((v) => v.liquidationDistancePct ?? (v.healthFactor !== undefined && Number.isFinite(v.healthFactor) ? lendingDistancePct(v.healthFactor) : undefined))
    .filter((x): x is number => x !== undefined && Number.isFinite(x));

  // A partial NAV would read as a loss, so with a venue down the drawdown comes from the last complete sample.
  const complete = ok.length === venues.length;
  const lastGood = history.at(-1);
  const dd = complete ? drawdownPct(history, navUsd, now) : lastGood ? drawdownPct(history, lastGood.nav, now) : 0;
  const max = mandate.portfolio.max_drawdown_24h_pct;

  return {
    asOf: now,
    navUsd,
    grossExposureUsd,
    venues,
    exposure: [...rows.values()].sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd)),
    risk: {
      minHealthFactor: hfs.length ? Math.min(...hfs) : null,
      nearestLiquidationPct: distances.length ? Math.min(...distances) : null,
      drawdown24hPct: dd,
      breaker: !(dd < max) ? "tripped" : dd >= BREAKER_WARN_RATIO * max ? "warn" : "ok",
    },
  };
}

async function snapshotOf(a: NonNullable<AdapterRegistry[keyof AdapterRegistry]>, timeoutMs: number): Promise<VenueSnapshot> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no snapshot within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([a.snapshot(), timeout]);
  } catch (e) {
    return { venue: a.id, env: a.env, label: a.label, positions: [], error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Live portfolio with a short cache (one snapshot round serves concurrent callers) and a NAV history sampled
 * on the injected clock. `forRisk` is what gate 4 uses: it throws when any venue is missing, so risk fails closed.
 */
export function createPortfolio(opts: {
  adapters: AdapterRegistry;
  mandate: Mandate;
  clock: Clock;
  ttlMs?: number;
  sampleEveryMs?: number;
  snapshotTimeoutMs?: number;
  /** Keeps the 24h NAV samples across restarts (nav.jsonl). One directory per environment and account: another's NAV reads as a drawdown. */
  dataDir?: string;
}) {
  const ttl = opts.ttlMs ?? 2000;
  const every = opts.sampleEveryMs ?? 60_000;
  const navFile = opts.dataDir === undefined ? undefined : join(opts.dataDir, "nav.jsonl");
  const start = opts.clock.now();
  const history: NavSample[] = navFile ? loadJsonl(navFile, isSample, (all) => all.filter((s) => start - s.t <= DAY_MS).sort((a, b) => a.t - b.t)) : [];
  let cached: { at: number; value: Promise<Portfolio> } | undefined;
  let unsaved: string | undefined;

  async function compute(): Promise<Portfolio> {
    const adapters = Object.values(opts.adapters).filter((a) => a !== undefined);
    const venues = await Promise.all(adapters.map((a) => snapshotOf(a, opts.snapshotTimeoutMs ?? 5000)));
    const now = opts.clock.now();
    const pf = computePortfolio(venues, history, opts.mandate, now);
    if (pf.venues.every((v) => !v.error) && Number.isFinite(pf.navUsd) && (!history.length || now - history.at(-1)!.t >= every)) {
      const sample = { t: now, nav: pf.navUsd };
      // Display keeps working on a failed write; forRisk fails closed instead, as a lost peak would hide a drawdown after a restart.
      if (navFile) try {
        appendJsonl(navFile, sample);
      } catch (e) {
        unsaved = e instanceof Error ? e.message : String(e);
      }
      history.push(sample);
      while (now - history[0].t > DAY_MS) history.shift();
    }
    return pf;
  }

  async function get(): Promise<Portfolio> {
    const now = opts.clock.now();
    if (!cached || now - cached.at >= ttl) {
      const value = compute();
      cached = { at: now, value };
      value.catch(() => (cached = undefined));
    }
    return cached.value;
  }

  return {
    get,
    async forRisk(): Promise<Portfolio> {
      const pf = await get();
      if (unsaved) throw new Error(`the NAV log could not be written (${unsaved}); failing closed until restart`);
      const down = pf.venues.filter((v) => v.error);
      if (down.length) throw new Error(`portfolio incomplete: ${down.map((v) => `${v.venue}: ${v.error}`).join("; ")}`);
      return pf;
    },
    invalidate() {
      cached = undefined;
    },
    history: (): readonly NavSample[] => history,
  };
}
export type LivePortfolio = ReturnType<typeof createPortfolio>;
