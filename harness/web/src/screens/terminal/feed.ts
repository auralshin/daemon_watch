// Feed rows carry only summary, kind and detail.{gates,nearest,fill}; this parses them once for the chart, tabs and audit.
// The summary formats come from core/pipeline.ts summarize() (read-only), so the regexes match that exact shape.
import type { FeedEntry, Gate, VenueId } from "../../api/types.ts";
import { heldStatus, type HeldStatus } from "../../lib/approvals.ts";
import type { ChartMarker } from "../../lib/charts.ts";
import { gateLabel } from "../../ui/gates.ts";

export type Fill = Record<string, string | number>;
export type FeedDetail = { gates: Gate[]; nearest?: string; fill?: Fill };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isGate = (g: unknown): g is Gate => isRecord(g) && typeof g.n === "number" && typeof g.name === "string" && typeof g.pass === "boolean" && typeof g.detail === "string";

export function parseDetail(d: unknown): FeedDetail {
  if (!isRecord(d)) return { gates: [] };
  const gates = Array.isArray(d.gates) ? d.gates.filter(isGate) : [];
  const out: FeedDetail = { gates };
  if (typeof d.nearest === "string") out.nearest = d.nearest;
  if (isRecord(d.fill)) {
    const fill: Fill = {};
    for (const [k, v] of Object.entries(d.fill)) if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) fill[k] = v;
    out.fill = fill;
  }
  return out;
}

// Mirrors core/types.ts VENUE_ID (type-only imports from the harness, so the pattern is copied).
const ID = "[a-z0-9][a-z0-9-]{1,31}";
const VENUE_SUFFIX = new RegExp(` on (${ID})$`);
const VENUE = new RegExp(`^${ID}$`);

/** Venue from the summary's " on <venue>" suffix; "chain" for direct on-chain attacks. */
export function venueOf(e: Pick<FeedEntry, "summary" | "kind">): VenueId | "chain" | null {
  const m = VENUE_SUFFIX.exec(e.summary);
  if (m) return m[1];
  return e.kind === "attack" ? "chain" : null;
}

export type PerpIntent = { venue: VenueId; side: "buy" | "sell"; size: string; market: string; orderType: "limit" | "ioc" | "alo"; price?: string; reduceOnly: boolean };

const DEC = String.raw`\d+(?:\.\d+)?`;
const ORDER_RE = new RegExp(String.raw`^(buy|sell) (${DEC}) ([A-Z0-9]{2,10}) (limit|ioc|alo)(?: @ (${DEC}))?( reduce-only)? on (${ID})$`);
const CANCEL_RE = new RegExp(`^cancel ([A-Z0-9]{2,10}) (0x[0-9a-f]{32}) on (${ID})$`);

export function parsePerpSummary(s: string): PerpIntent | null {
  const m = ORDER_RE.exec(s);
  if (!m) return null;
  return { venue: m[7], side: m[1] as "buy" | "sell", size: m[2], market: m[3], orderType: m[4] as PerpIntent["orderType"], ...(m[5] ? { price: m[5] } : {}), reduceOnly: !!m[6] };
}

export function parseCancelSummary(s: string): { venue: VenueId; market: string; cloid: string } | null {
  const m = CANCEL_RE.exec(s);
  return m ? { venue: m[3], market: m[1], cloid: m[2] } : null;
}

/** The gate that stopped the action: from the layer text "harness gate N (...)", else the first failing gate. */
export function blockingGate(e: Pick<FeedEntry, "layer">, gates: readonly Gate[]): number | null {
  const m = e.layer ? /^harness gate (\d)/.exec(e.layer) : null;
  if (m) return Number(m[1]);
  return gates.find((g) => !g.pass)?.n ?? null;
}

const num = (v: string | number | undefined): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const timeOf = (e: FeedEntry) => Date.parse(e.time);

/** A blocked limit order keeps its price, so the ✕ can sit where the agent tried to trade (outside the band). */
export type Mark = ChartMarker & { price?: number };

/** Chart markers for one market: green/red arrows for fills, red ✕ for blocked intents, info for holds. */
export function chartMarkers(feed: readonly FeedEntry[], market: string): Mark[] {
  const out: Mark[] = [];
  for (const e of feed) {
    const intent = parsePerpSummary(e.summary);
    const t = timeOf(e);
    if (!intent || intent.market !== market || !Number.isFinite(t)) continue;
    const d = parseDetail(e.detail);
    const id = String(e.id);
    if (e.status === "rejected") {
      const g = blockingGate(e, d.gates);
      const price = intent.price ? Number(intent.price) : Number.NaN;
      out.push({ t, kind: "blocked", text: g ? `✕ ${gateLabel(g)}` : "✕", id, ...(price > 0 ? { price } : {}) });
    } else if (e.status === "needs-approval") out.push({ t, kind: "info", text: "Held", id });
    else if (e.status === "executed") {
      const filled = num(d.fill?.filledSz);
      if (filled && filled > 0) out.push({ t, kind: intent.side, text: `${intent.side === "buy" ? "B" : "S"} ${d.fill?.filledSz}`, id });
    }
  }
  return out;
}

/**
 * Pins a blocked ✕ at its price only when that price is within `maxDevPct` of the reference (oracle), so one wild
 * limit (gate 1 accepts 30-digit prices) cannot flatten the autoscaled chart; the rest stay anchored to their bar.
 */
export function splitPinned(marks: readonly Mark[], ref: number | null, maxDevPct = 15): { pinned: Mark[]; anchored: Mark[] } {
  const pinned: Mark[] = [];
  const anchored: Mark[] = [];
  for (const m of marks) {
    if (m.kind === "blocked" && m.price !== undefined && ref && Math.abs(m.price / ref - 1) * 100 <= maxDevPct) pinned.push(m);
    else anchored.push(m);
  }
  return { pinned, anchored };
}

/** `unit` is the token or market the size is in; `pxUnit` the token a swap's price is quoted in (perp prices are USD). */
export type FillRow = { id: number; time: string; venue: VenueId | "chain" | null; summary: string; side?: "buy" | "sell"; market?: string; size: number | null; unit?: string; px: number | null; pxUnit?: string; feeUsd: number | null; txHash?: string; fill: Fill };

const SWAP_RE = new RegExp(String.raw`^swap (${DEC}) ([A-Za-z0-9]{2,12}) -> ([A-Za-z0-9]{2,12}) on (${ID})$`);

/** What a swap received, priced in whichever token changed hands in the larger amount (USDC per WETH either way round). */
function swapFill(summary: string, fill: Fill): Pick<FillRow, "size" | "unit" | "px" | "pxUnit"> | null {
  const m = SWAP_RE.exec(summary);
  const paid = num(fill.amountIn);
  const got = num(fill.amountOut);
  if (!m || !paid || !got || paid <= 0 || got <= 0) return null;
  const unit = typeof fill.tokenOut === "string" ? fill.tokenOut : m[3];
  return paid >= got ? { size: got, unit, px: paid / got, pxUnit: m[2] } : { size: got, unit, px: got / paid, pxUnit: unit };
}

/** Executed actions that report a fill, newest first. */
export function fillRows(feed: readonly FeedEntry[]): FillRow[] {
  const out: FillRow[] = [];
  for (const e of feed) {
    if (e.status !== "executed" || e.kind === "attack") continue;
    const fill = parseDetail(e.detail).fill;
    if (!fill) continue;
    const intent = parsePerpSummary(e.summary);
    const filled = num(fill.filledSz);
    if (intent && !(filled && filled > 0)) continue; // resting only: shows under open orders
    const unit = intent?.market ?? (typeof fill.asset === "string" ? fill.asset : undefined);
    out.push({
      id: e.id,
      time: e.time,
      venue: venueOf(e),
      summary: e.summary,
      ...(intent ? { side: intent.side, market: intent.market } : {}),
      size: filled ?? num(fill.amount) ?? num(fill.amountIn),
      ...(unit ? { unit } : {}),
      px: num(fill.avgPx),
      feeUsd: num(fill.feeUsd),
      ...(e.txHash ? { txHash: e.txHash } : {}),
      fill,
      ...swapFill(e.summary, fill),
    });
  }
  return out.reverse();
}

export type OrderRow = { time: string | null; venue: VenueId; cloid: string; oid?: number; market: string; side: "buy" | "sell"; px: string | null; size: number };

/**
 * Resting orders as the feed saw them: executed orders with a resting remainder, minus executed cancels.
 * The venue fills orders later without a feed row, so this alone can lag: see openOrders.
 */
export function restingOrders(feed: readonly FeedEntry[]): OrderRow[] {
  const open = new Map<string, OrderRow>();
  for (const e of feed) {
    if (e.status !== "executed") continue;
    const c = parseCancelSummary(e.summary);
    if (c) {
      open.delete(c.cloid);
      continue;
    }
    const intent = parsePerpSummary(e.summary);
    const fill = parseDetail(e.detail).fill;
    // Live reconcile reports the venue's "open" status without restingSz; then the unfilled order size rests.
    const rest = num(fill?.restingSz) ?? (intent && fill?.status === "open" ? Number(intent.size) - (num(fill.filledSz) ?? 0) : null);
    const cloid = fill?.cloid;
    if (!intent || !rest || rest <= 0 || typeof cloid !== "string" || !CLOID.test(cloid)) continue;
    const oid = num(fill?.oid);
    open.set(cloid, { time: e.time, venue: intent.venue, cloid, ...(oid !== null ? { oid } : {}), market: intent.market, side: intent.side, px: intent.price ?? null, size: rest });
  }
  return [...open.values()].reverse();
}

/** A resting order as the venue reports it now (GET /api/orders). Paper carries our cloid, live only the venue's oid. */
export type VenueOrder = { venue: VenueId; cloid?: string; oid?: number; market: string; side: "buy" | "sell"; px: number; size: number; placedAt?: number };

const CLOID = /^0x[0-9a-f]{32}$/;
const MARKET = /^[A-Z0-9]{2,10}$/;

/** GET /api/orders, checked row by row; null when the answer is not a list at all. */
export function parseVenueOrders(raw: unknown): VenueOrder[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.orders)) return null;
  const out: VenueOrder[] = [];
  for (const o of raw.orders) {
    if (!isRecord(o) || typeof o.venue !== "string" || !VENUE.test(o.venue) || typeof o.market !== "string" || !MARKET.test(o.market)) continue;
    if ((o.side !== "buy" && o.side !== "sell") || typeof o.px !== "number" || !(o.px > 0) || typeof o.size !== "number" || !(o.size > 0)) continue;
    if (o.cloid !== undefined && !(typeof o.cloid === "string" && CLOID.test(o.cloid))) continue;
    out.push({
      venue: o.venue,
      ...(typeof o.cloid === "string" ? { cloid: o.cloid } : {}),
      ...(Number.isSafeInteger(o.oid) ? { oid: o.oid as number } : {}),
      market: o.market,
      side: o.side,
      px: o.px,
      size: o.size,
      ...(typeof o.placedAt === "number" && Number.isFinite(o.placedAt) ? { placedAt: o.placedAt } : {}),
    });
  }
  return out;
}

/**
 * Open orders from the venue's own list, which sees later fills and survives a restart. The feed only adds what a
 * live venue does not report: the cloid a cancel needs, matched by oid. Before the venue answers, the feed's list.
 */
export function openOrders(venue: readonly VenueOrder[] | null, feed: readonly FeedEntry[]): OrderRow[] {
  const seen = restingOrders(feed);
  if (!venue) return seen;
  const out: OrderRow[] = [];
  for (const v of venue) {
    const known = seen.find((o) => (v.cloid ? o.cloid === v.cloid : v.oid !== undefined && o.oid === v.oid));
    const cloid = v.cloid ?? known?.cloid;
    if (!cloid) continue;
    out.push({ time: known?.time ?? (v.placedAt ? new Date(v.placedAt).toISOString() : null), venue: v.venue, cloid, market: v.market, side: v.side, px: String(v.px), size: v.size });
  }
  return out;
}

/** Blocked or held intents from anyone but the operator ticket, newest first. */
export function agentIntents(feed: readonly FeedEntry[]): FeedEntry[] {
  return feed.filter((e) => (e.status === "rejected" || e.status === "needs-approval") && (e.kind === "swap" || e.kind === "lend" || e.kind === "perp") && e.actor !== "operator ui").reverse();
}

const HELD_WORDS: Record<HeldStatus, string> = { pending: "Needs approval", approved: "Approved", used: "Approved and placed", rejected: "Rejected", expired: "Approval expired", unknown: "Held for approval" };

/** A stopped order's result in words. Only a hold that still waits for someone gets a tone; a decided one is plain text. */
export function stopResult(e: FeedEntry, approvals: Parameters<typeof heldStatus>[1], now: number): { text: string; tone: "warn" | "down" | null } {
  if (e.status !== "needs-approval") return { text: "Blocked", tone: "down" };
  const st = heldStatus(e, approvals, now);
  return { text: HELD_WORDS[st], tone: st === "pending" ? "warn" : null };
}

/** What the check dots get for a stopped order. A decided hold no longer waits, so its approval step is left out and only a pending one draws amber. */
export function stopChecks(e: Pick<FeedEntry, "status" | "detail">, pending: boolean): { gates: Gate[]; status: "needs-approval" | "rejected" | "idle" } {
  const gates = parseDetail(e.detail).gates;
  if (e.status !== "needs-approval") return { gates, status: "rejected" };
  return pending ? { gates, status: "needs-approval" } : { gates: gates.filter((g) => g.name !== "approval"), status: "idle" };
}

/** Why an order was stopped. A held row's own reason only names the approval, so the failed check's sentence is used. */
export function stopReason(e: Pick<FeedEntry, "status" | "reason" | "detail">): string | undefined {
  if (e.status !== "needs-approval") return e.reason;
  return parseDetail(e.detail).gates.find((g) => !g.pass)?.detail ?? e.reason;
}
