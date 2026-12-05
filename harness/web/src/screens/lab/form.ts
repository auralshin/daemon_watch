// Strategy Lab form: raw drafts in state, parsed once at submit into the exact bodies the server's strict schemas accept.
import type { Action, BlackScholesInput, PaperConfig, RunConfig, ScenarioId, SimTrade, VenueId } from "../../api/types.ts";
import { fmtHash } from "../../lib/format.ts";
import { GATE_NAMES, gateLabel } from "../../ui/gates.ts";
import { actionLabel } from "../terminal/ticket.ts";

export type ParamValue = number | string | boolean;
export type ParamDraft = Record<string, string | boolean>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: Record<string, string> };
type DataSpec = RunConfig["data"];

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const HL_INTERVALS = { "1h": HOUR, "4h": 4 * HOUR, "1d": DAY } as const;
export type HlInterval = keyof typeof HL_INTERVALS;
/** Hyperliquid serves only the most recent 5000 candles per interval. */
export const HL_MAX_CANDLES = 5000;
export const PAPER_INTERVALS = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": HOUR } as const;
export type PaperInterval = keyof typeof PAPER_INTERVALS;

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
/** Empty or malformed input is undefined, never 0. */
export function parseNumber(raw: string): number | undefined {
  const t = raw.trim();
  if (!NUMBER.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

export function draftFromDefaults(defaults: Record<string, ParamValue>): ParamDraft {
  return Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, typeof v === "boolean" ? v : String(v)]));
}

export function parseParams(defaults: Record<string, ParamValue>, draft: ParamDraft): Parsed<Record<string, ParamValue>> {
  const out: Record<string, ParamValue> = {};
  const errors: Record<string, string> = {};
  for (const [k, d] of Object.entries(defaults)) {
    const raw = draft[k] ?? (typeof d === "boolean" ? d : String(d));
    if (typeof d === "boolean") out[k] = raw === true;
    else if (typeof d === "number") {
      const n = typeof raw === "string" ? parseNumber(raw) : undefined;
      if (n === undefined) errors[k] = "enter a number";
      else out[k] = n;
    } else {
      const s = typeof raw === "string" ? raw.trim() : "";
      if (s.length > 100) errors[k] = "at most 100 characters";
      else out[k] = s;
    }
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: out };
}

export type DataDraft = {
  source: "hyperliquid" | "synthetic";
  market: string;
  interval: HlInterval;
  days: string;
  model: "gbm" | "merton";
  startPx: string;
  bars: string;
  intervalMin: string;
  driftPct: string;
  volPct: string;
};
export const DEFAULT_DATA: DataDraft = { source: "hyperliquid", market: "ETH", interval: "1h", days: "90", model: "merton", startPx: "3000", bars: "2000", intervalMin: "60", driftPct: "0", volPct: "70" };

const MARKET = /^[A-Z0-9]{2,10}$/;
export function parseMarket(raw: string): string | undefined {
  const m = raw.trim().toUpperCase();
  return MARKET.test(m) ? m : undefined;
}
const int = (raw: string, lo: number, hi: number): number | undefined => {
  const n = parseNumber(raw);
  return n !== undefined && Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
};

/** `now` is injected so the range is reproducible; the end snaps to an interval boundary (stable cache keys server-side). */
export function parseData(d: DataDraft, now: number): Parsed<DataSpec> {
  const errors: Record<string, string> = {};
  const market = parseMarket(d.market);
  if (!market) errors.market = "2-10 letters or digits, e.g. ETH";
  if (d.source === "hyperliquid") {
    const step = HL_INTERVALS[d.interval];
    const days = int(d.days, 1, 3650);
    if (days === undefined) errors.days = "whole days, 1 or more";
    else if ((days * DAY) / step > HL_MAX_CANDLES) errors.days = `at most ${Math.floor((HL_MAX_CANDLES * step) / DAY)} days at ${d.interval} (Hyperliquid keeps the latest ${HL_MAX_CANDLES} candles)`;
    if (!market || days === undefined || errors.days) return { ok: false, errors };
    const end = Math.floor(now / step) * step;
    return { ok: true, value: { source: "hyperliquid", market, interval: d.interval, start: end - days * DAY, end } };
  }
  const startPx = parseNumber(d.startPx);
  const bars = int(d.bars, 10, 20_000);
  const mins = int(d.intervalMin, 1, 1440);
  const drift = parseNumber(d.driftPct);
  const vol = parseNumber(d.volPct);
  if (startPx === undefined || startPx <= 0) errors.startPx = "a positive price";
  if (bars === undefined) errors.bars = "10 to 20,000 bars";
  if (mins === undefined) errors.intervalMin = "1 to 1440 minutes";
  if (drift === undefined) errors.driftPct = "enter a number";
  if (vol === undefined || vol < 0 || vol > 500) errors.volPct = "0 to 500 %";
  if (!market || startPx === undefined || bars === undefined || mins === undefined || drift === undefined || vol === undefined || Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { source: "synthetic", model: d.model, market, startPx, bars, intervalMs: mins * 60_000, drift: drift / 100, vol: vol / 100 } };
}

/** Spreads the picked scenarios evenly through the run as fractions of its span. */
export function spreadScenarios(ids: readonly ScenarioId[]): { id: ScenarioId; at: number }[] {
  return ids.slice(0, 10).map((id, k, all) => ({ id, at: Math.round(((k + 1) / (all.length + 1)) * 1000) / 1000 }));
}

export type CostDraft = { cash: string; taker: string; maker: string; seed: string };
export const DEFAULT_COSTS: CostDraft = { cash: "100000", taker: "4.5", maker: "1.5", seed: "lab-1" };
type Base = Pick<RunConfig, "seed" | "initialCashUsd" | "feesBps">;

function parseCosts(c: CostDraft, errors: Record<string, string>): Base | undefined {
  const cash = parseNumber(c.cash);
  const taker = parseNumber(c.taker);
  const maker = parseNumber(c.maker);
  const seed = c.seed.trim();
  if (cash === undefined || cash <= 0 || cash > 1e9) errors.cash = "a positive amount up to 1B";
  if (taker === undefined || taker < 0 || taker > 1000) errors.taker = "0 to 1000 bp";
  if (maker === undefined || maker < -100 || maker > 1000) errors.maker = "-100 to 1000 bp";
  if (!seed || seed.length > 64) errors.seed = "1-64 characters";
  if (cash === undefined || taker === undefined || maker === undefined || Object.keys(errors).length) return undefined;
  return { seed, initialCashUsd: cash, feesBps: { taker, maker } };
}

export type LabDraft = {
  strategy: string;
  defaults: Record<string, ParamValue>;
  params: ParamDraft;
  costs: CostDraft;
  enforceMandate: boolean;
};

export function parseRun(f: LabDraft, data: DataDraft, scenarios: readonly ScenarioId[], now: number): Parsed<RunConfig> {
  const errors: Record<string, string> = {};
  const p = parseParams(f.defaults, f.params);
  if (!p.ok) for (const [k, v] of Object.entries(p.errors)) errors[`param.${k}`] = v;
  const d = parseData(data, now);
  if (!d.ok) Object.assign(errors, d.errors);
  const base = parseCosts(f.costs, errors);
  if (!f.strategy) errors.strategy = "pick a strategy";
  if (!p.ok || !d.ok || !base || Object.keys(errors).length) return { ok: false, errors };
  const s = spreadScenarios(scenarios);
  return { ok: true, value: { ...base, strategy: f.strategy, params: p.value, data: d.value, ...(s.length ? { scenarios: s } : {}), enforceMandate: f.enforceMandate } };
}

export function parsePaper(f: LabDraft, market: string, interval: PaperInterval): Parsed<PaperConfig> {
  const errors: Record<string, string> = {};
  const p = parseParams(f.defaults, f.params);
  if (!p.ok) for (const [k, v] of Object.entries(p.errors)) errors[`param.${k}`] = v;
  const m = parseMarket(market);
  if (!m) errors.market = "2-10 letters or digits, e.g. ETH";
  const base = parseCosts(f.costs, errors);
  if (!f.strategy) errors.strategy = "pick a strategy";
  if (!p.ok || !m || !base || Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { ...base, strategy: f.strategy, params: p.value, enforceMandate: f.enforceMandate, market: m, intervalMs: PAPER_INTERVALS[interval] } };
}

export type OrderRow = SimTrade & { filledAt?: number };
const optNum = (s: string | undefined): number | undefined => (s === undefined ? undefined : parseNumber(s));

/**
 * One row per order the strategy sent. The engine reports a resting order's fills as later rows with the same action;
 * each is added to the oldest such order that still has size left. Price and size are the fill's (average price), or what was asked for.
 */
export function orderRows(trades: readonly SimTrade[]): OrderRow[] {
  const out: OrderRow[] = [];
  const open = new Map<string, OrderRow[]>();
  for (const t of trades) {
    const a = t.action;
    const k = a.type === "order" && t.status === "executed" ? JSON.stringify(a) : "";
    const o = t.usd !== undefined ? open.get(k)?.[0] : undefined;
    if (o && a.type === "order") {
      const size = (o.usd === undefined ? 0 : (o.size ?? 0)) + (t.size ?? 0);
      const usd = (o.usd ?? 0) + t.usd!;
      Object.assign(o, { size, usd, px: size > 0 ? usd / size : t.px, filledAt: t.t });
      if (size >= Number(a.size) - 1e-9) open.get(k)!.shift();
      continue;
    }
    const row: OrderRow = a.type === "order" ? { ...t, px: t.px ?? optNum(a.price), size: t.size ?? optNum(a.size) } : { ...t };
    if (t.usd !== undefined) row.filledAt = t.t;
    else if (k) open.set(k, [...(open.get(k) ?? []), row]);
    out.push(row);
  }
  return out;
}

/** How much of a perp order filled. Undefined for anything that cannot rest (swaps, lending, cancels) or that did not execute. */
export function fillState(r: OrderRow): "filled" | "partly" | "none" | undefined {
  if (r.action.type !== "order" || r.status !== "executed") return undefined;
  if (r.usd === undefined) return "none";
  return (r.size ?? 0) < Number(r.action.size) - 1e-9 ? "partly" : "filled";
}

/** "4 risk" → { n: 4, name: "risk" }; keys come from the engine as `${gate.n} ${gate.name}`. */
export function gateBars(rej: Record<string, number> | undefined): { n: number; name: string; count: number }[] {
  const out: { n: number; name: string; count: number }[] = [];
  for (const [k, count] of Object.entries(rej ?? {})) {
    const m = /^(\d+)\s+(.*)$/.exec(k);
    if (!m || !(count > 0)) continue;
    out.push({ n: Number(m[1]), name: m[2] || (GATE_NAMES[Number(m[1]) - 1] ?? "check"), count });
  }
  return out.sort((a, b) => a.n - b.n || b.count - a.count);
}

/** The check that stopped an order, by name; the engine's own reason is kept when it is not the check's name ("approval"). */
export const checkLabel = (n: number, name: string): string => (name === GATE_NAMES[n - 1] ? gateLabel(n) : `${gateLabel(n)} (${name})`);

const ORDER_TYPE = { ioc: "market", limit: "limit", alo: "post-only" } as const;
/** An action in words. A perp order gives its side apart (the one coloured word); its price and size have their own columns. */
export function orderWords(a: Action, name?: (venue: VenueId) => string): { side?: "Buy" | "Sell"; words: string } {
  if (a.type === "order") return { side: a.side === "buy" ? "Buy" : "Sell", words: `${ORDER_TYPE[a.orderType]}${a.reduceOnly ? ", reduce-only" : ""}` };
  if (a.type === "cancel") return { words: `Cancel ${a.market} order ${fmtHash(a.cloid)}` };
  return { words: actionLabel(a, name) };
}

export type BsDraft = { spot: string; strike: string; days: string; volPct: string; ratePct: string; type: "call" | "put" };
export const DEFAULT_BS: BsDraft = { spot: "", strike: "", days: "30", volPct: "60", ratePct: "4", type: "put" };

/** Empty spot or strike fall back to the live mid (strike: at the money). */
export function parseBs(d: BsDraft, liveSpot: number | null): Parsed<BlackScholesInput> {
  const errors: Record<string, string> = {};
  const S = d.spot.trim() ? parseNumber(d.spot) : (liveSpot ?? undefined);
  const K = d.strike.trim() ? parseNumber(d.strike) : S;
  const days = parseNumber(d.days);
  const vol = parseNumber(d.volPct);
  const r = parseNumber(d.ratePct);
  if (S === undefined || S <= 0) errors.spot = d.spot.trim() ? "a positive price" : "waiting for the live price";
  if (K === undefined || K <= 0) errors.strike = "a positive strike";
  if (days === undefined || days <= 0 || days > 3650) errors.days = "1 to 3650 days";
  if (vol === undefined || vol <= 0 || vol > 1000) errors.volPct = "0 to 1000 %";
  if (r === undefined || r < -100 || r > 100) errors.ratePct = "-100 to 100 %";
  if (S === undefined || K === undefined || days === undefined || vol === undefined || r === undefined || Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { S, K, T: days / 365, vol: vol / 100, r: r / 100, type: d.type } };
}

/** Cost of puts that cover a long position; null when there is nothing long to protect. */
export function hedgeCost(exposureUsd: number | null | undefined, spot: number, strike: number, put: { price: number; delta: number }) {
  if (!(typeof exposureUsd === "number" && exposureUsd > 0) || !(spot > 0) || !(strike > 0) || !Number.isFinite(put.price)) return null;
  const units = exposureUsd / spot;
  const costUsd = units * put.price;
  return {
    units,
    costUsd,
    costPct: (costUsd / exposureUsd) * 100,
    /** Worst case at expiry: the fall to the strike plus the premium. */
    maxLossUsd: Math.max(0, exposureUsd - units * strike) + costUsd,
    hedgeDelta: units * put.delta,
  };
}

type Pt = { t: number; v: number };
/** Appends a live paper point, replacing a same-time point; returns the same array when nothing changes. */
export function appendPoint(points: readonly Pt[], p: Pt): readonly Pt[] {
  if (!Number.isFinite(p.t) || !Number.isFinite(p.v)) return points;
  const last = points[points.length - 1];
  if (!last || p.t > last.t) return [...points, p];
  if (p.t === last.t && p.v !== last.v) return [...points.slice(0, -1), p];
  return points;
}

/** Drawdown from the running peak in percent, as negative numbers for the lower chart pane. */
export function drawdownFromEquity(points: readonly Pt[]): Pt[] {
  let peak = -Infinity;
  return points.map((p) => {
    peak = Math.max(peak, p.v);
    return { t: p.t, v: peak > 0 ? (p.v / peak - 1) * 100 : 0 };
  });
}
