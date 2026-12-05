// Pure Hyperliquid helpers: wire types, l2 diff application, compressed payload decoding, tick rules.
// Wire shapes checked against the live mainnet socket on 2026-11-29.

export type WsLevel = { px: string; sz: string; n: number };
export type WsBook = { coin: string; levels: [WsLevel[], WsLevel[]]; time: number };
export type WsL2Diff = { c: string; t: number; l: [{ p: string; s: string }[], { p: string; s: string }[]]; r: [number[], number[]] };
export type WsL2 = { s: WsBook } | { u: WsL2Diff } | { c: string };
export type WsTrade = { coin: string; side: "A" | "B"; px: string; sz: string; time: number; hash: string; tid: number; users: [string, string] };
export type HlCandle = { t: number; T: number; s: string; i: string; o: string; c: string; h: string; l: string; v: string; n: number };
export type PerpsAssetCtx = {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium?: string | null;
  oraclePx: string;
  markPx: string;
  midPx?: string | null;
  impactPxs?: [string, string] | null;
  dayBaseVlm?: string;
};
export type FastAssetCtx = { markPx?: string; midPx?: string | null };
export type CandleInterval = "1m" | "3m" | "5m" | "15m" | "30m" | "1h" | "2h" | "4h" | "8h" | "12h" | "1d" | "3d" | "1w" | "1M";
/** Both times sit in one UTC-aligned candle (intervals up to 1d), so no bar opened in between. */
export const sameCandle = (a: number, b: number, ms: number): boolean => Math.floor(a / ms) === Math.floor(b / ms);

/** A book level as the UI keeps it. `n` is unknown (null) after a diff, which carries no order count. */
export type Level = { px: string; sz: string; n: number | null };
export type Book = { coin: string; time: number; bids: Level[]; asks: Level[] };

export function bookFromSnapshot(b: WsBook): Book {
  return { coin: b.coin, time: b.time, bids: b.levels[0].map((x) => ({ ...x })), asks: b.levels[1].map((x) => ({ ...x })) };
}

/** Removes the `r` indexes (positions in the previous book), then upserts `l` by price, keeping each side sorted. */
export function applyL2Diff(book: Book, d: WsL2Diff): Book {
  const side = (prev: Level[], removed: number[], upserts: { p: string; s: string }[], desc: boolean): Level[] => {
    const drop = new Set(removed);
    const next = prev.filter((_, i) => !drop.has(i));
    for (const u of upserts) {
      const i = next.findIndex((x) => x.px === u.p);
      // A zero size is not documented for diffs; treat it as a removal rather than show an empty level.
      if (Number(u.s) === 0) {
        if (i >= 0) next.splice(i, 1);
      } else if (i >= 0) next[i] = { px: u.p, sz: u.s, n: null };
      else next.push({ px: u.p, sz: u.s, n: null });
    }
    return next.sort((a, b) => (desc ? Number(b.px) - Number(a.px) : Number(a.px) - Number(b.px)));
  };
  return { coin: book.coin, time: d.t, bids: side(book.bids, d.r[0], d.l[0], true), asks: side(book.asks, d.r[1], d.l[1], false) };
}

/** base64 → raw DEFLATE (no zlib or gzip wrapper) → UTF-8 JSON. Works in browsers and Node 24. */
export async function decodeCompressed<T>(b64: string): Promise<T> {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return JSON.parse(await new Response(stream).text()) as T;
}

/** Cumulative size per level, for depth bars. */
export function cumulative(levels: Level[]): number[] {
  let sum = 0;
  return levels.map((l) => (sum += Number(l.sz)));
}

/** Mid and spread from the best levels; null when either side is empty. */
export function spread(book: Pick<Book, "bids" | "asks">): { mid: number; abs: number; bps: number } | null {
  const bid = book.bids[0];
  const ask = book.asks[0];
  if (!bid || !ask) return null;
  const b = Number(bid.px);
  const a = Number(ask.px);
  const mid = (a + b) / 2;
  return { mid, abs: a - b, bps: mid > 0 ? ((a - b) / mid) * 1e4 : 0 };
}

/**
 * Perp price rule: at most 5 significant figures and at most (6 - szDecimals) decimals;
 * integer prices are always allowed. Returns the rounded price as a decimal string.
 */
export function roundPerpPx(px: number, szDecimals: number): string {
  if (!Number.isFinite(px) || px <= 0) return "0";
  if (Number.isInteger(px)) return String(px);
  const maxDp = Math.max(0, 6 - szDecimals);
  const intDigits = Math.max(1, Math.floor(Math.log10(px)) + 1);
  const dp = Math.min(maxDp, Math.max(0, 5 - intDigits));
  const s = px.toFixed(dp);
  return dp > 0 ? s.replace(/\.?0+$/, "") : s;
}

/** Size rounded down to szDecimals, as a decimal string. */
export function roundSize(sz: number, szDecimals: number): string {
  if (!Number.isFinite(sz) || sz <= 0) return "0";
  const f = 10 ** szDecimals;
  return (Math.floor(sz * f + 1e-9) / f).toFixed(szDecimals);
}

/** Hourly funding as simple APR percent (funding × 8760 × 100), labelled "APR (simple)" in the UI. */
export const fundingAprPct = (hourly: number): number => hourly * 8760 * 100;

/** Market data network: paper always fills on mainnet prices; live trades its own network, testnet-only today, so testnet when unreported. */
export const marketNetwork = (mode: "paper" | "live" | undefined, venue: "mainnet" | "testnet" | undefined): "mainnet" | "testnet" => (mode === "live" ? (venue ?? "testnet") : "mainnet");
