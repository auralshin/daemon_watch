// One Hyperliquid public WebSocket per tab, shared by every component. Subscriptions are ref-counted,
// so the socket and its data outlive any single screen. The handler mutates module state and schedules
// one animation-frame flush; components read immutable slices through useSyncExternalStore.
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  applyL2Diff,
  bookFromSnapshot,
  decodeCompressed,
  type Book,
  type CandleInterval,
  type FastAssetCtx,
  type HlCandle,
  type PerpsAssetCtx,
  type WsBook,
  type WsL2,
  type WsL2Diff,
  type WsTrade,
} from "./hl-core.ts";

export type HlNetwork = "mainnet" | "testnet";
export type HlSub = { type: string } & Record<string, string | number | boolean>;
export type HlStatus = {
  state: "idle" | "connecting" | "open" | "reconnecting";
  network: HlNetwork;
  rttMs: number | null;
  lastMessageAt: number | null;
  reconnects: number;
  error: string | null;
};
export type BookView = Book & { receivedAt: number };
export type PerpMeta = { name: string; szDecimals: number; maxLeverage: number; onlyIsolated?: boolean };

const WS_URL: Record<HlNetwork, string> = { mainnet: "wss://api.hyperliquid.xyz/ws", testnet: "wss://api.hyperliquid-testnet.xyz/ws" };
const INFO_URL: Record<HlNetwork, string> = { mainnet: "https://api.hyperliquid.xyz/info", testnet: "https://api.hyperliquid-testnet.xyz/info" };
const PING_MS = 30_000;
const SILENCE_MS = 65_000; // the server drops a client after 60 s without traffic
const IDLE_CLOSE_MS = 30_000;
const MAX_TRADES = 40;

let network: HlNetwork = "mainnet";
let ws: WebSocket | null = null;
let gen = 0;
let backoff = 250;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let pingSentAt = 0;
let queue: Promise<void> = Promise.resolve();
const subs = new Map<string, { sub: HlSub; refs: number }>();

let status: HlStatus = { state: "idle", network, rttMs: null, lastMessageAt: null, reconnects: 0, error: null };
const books = new Map<string, BookView>();
const trades = new Map<string, WsTrade[]>();
const ctxs = new Map<string, PerpsAssetCtx>();
let mids: Readonly<Record<string, FastAssetCtx>> = {};
const candleListeners = new Map<string, Set<(c: HlCandle) => void>>();

const listeners = new Set<() => void>();
let dirty = false;
function schedule() {
  if (dirty) return;
  dirty = true;
  const run = () => {
    dirty = false;
    for (const l of [...listeners]) l();
  };
  if (typeof requestAnimationFrame === "function" && document.visibilityState === "visible") requestAnimationFrame(run);
  else setTimeout(run, 100);
}
function setStatus(patch: Partial<HlStatus>) {
  status = { ...status, ...patch };
  schedule();
}

const keyOf = (s: HlSub) => JSON.stringify(Object.keys(s).sort().map((k) => [k, s[k]]));
const send = (msg: unknown) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
};

function connect() {
  clearTimeout(retryTimer);
  if (ws || subs.size === 0) return;
  const myGen = ++gen;
  const sock = new WebSocket(WS_URL[network]);
  ws = sock;
  setStatus({ state: status.reconnects > 0 ? "reconnecting" : "connecting", network });
  sock.onopen = () => {
    if (myGen !== gen) return;
    setStatus({ state: "open", error: null });
    for (const { sub } of subs.values()) send({ method: "subscribe", subscription: sub });
    ping();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (status.lastMessageAt && Date.now() - status.lastMessageAt > SILENCE_MS) sock.close();
      else ping();
    }, PING_MS);
  };
  sock.onmessage = (ev) => {
    if (myGen !== gen) return;
    const at = Date.now();
    queue = queue.then(() => (myGen === gen ? handle(String(ev.data), at) : undefined)).catch((e: unknown) => setStatus({ error: e instanceof Error ? e.message : String(e) }));
  };
  sock.onerror = () => setStatus({ error: "socket error" });
  sock.onclose = () => {
    if (myGen !== gen) return;
    ws = null;
    clearInterval(pingTimer);
    if (subs.size === 0) return setStatus({ state: "idle" });
    // Jittered backoff 250 ms → 5 s keeps us far below 30 new connections per minute.
    const wait = backoff * (0.5 + Math.random() * 0.5);
    backoff = Math.min(backoff * 2, 5000);
    setStatus({ state: "reconnecting", reconnects: status.reconnects + 1 });
    retryTimer = setTimeout(connect, wait);
  };
}

function ping() {
  pingSentAt = performance.now();
  send({ method: "ping" });
}

async function handle(raw: string, at: number) {
  let m: { channel?: string; data?: unknown };
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  backoff = 250;
  status = { ...status, lastMessageAt: at };
  switch (m.channel) {
    case "pong":
      status = { ...status, rttMs: Math.round(performance.now() - pingSentAt) };
      break;
    case "l2": {
      const d = m.data as WsL2;
      if ("s" in d) books.set(d.s.coin, { ...bookFromSnapshot(d.s), receivedAt: at });
      else {
        const diff = "u" in d ? d.u : await decodeCompressed<WsL2Diff>(d.c);
        const prev = books.get(diff.c);
        if (prev) books.set(diff.c, { ...applyL2Diff(prev, diff), receivedAt: at });
      }
      break;
    }
    case "l2Book": {
      const b = m.data as WsBook;
      books.set(b.coin, { ...bookFromSnapshot(b), receivedAt: at });
      break;
    }
    case "trades": {
      const list = m.data as WsTrade[];
      if (!list.length) break;
      const coin = list[0].coin;
      const seen = new Set<string>();
      const merged = [...list, ...(trades.get(coin) ?? [])]
        .sort((a, b) => b.time - a.time)
        .filter((t) => {
          const k = `${t.time}:${t.tid}`;
          return seen.has(k) ? false : (seen.add(k), true);
        });
      trades.set(coin, merged.slice(0, MAX_TRADES));
      break;
    }
    case "candle": {
      const c = m.data as HlCandle;
      for (const cb of candleListeners.get(`${c.s}:${c.i}`) ?? []) cb(c);
      break;
    }
    case "activeAssetCtx": {
      const d = m.data as { coin: string; ctx: PerpsAssetCtx };
      ctxs.set(d.coin, d.ctx);
      break;
    }
    case "fastAssetCtxs": {
      const d = typeof m.data === "string" ? await decodeCompressed<Record<string, FastAssetCtx>>(m.data) : (m.data as Record<string, FastAssetCtx>);
      const next: Record<string, FastAssetCtx> = { ...mids };
      for (const [coin, v] of Object.entries(d)) next[coin] = { ...next[coin], ...v };
      mids = next;
      break;
    }
    case "error":
      status = { ...status, error: String(m.data).slice(0, 200) };
      break;
  }
  schedule();
}

/** Ref-counted subscribe; returns the release function. Opens the socket on first use. */
export function subscribe(sub: HlSub): () => void {
  const key = keyOf(sub);
  const cur = subs.get(key);
  if (cur) cur.refs++;
  else {
    subs.set(key, { sub, refs: 1 });
    send({ method: "subscribe", subscription: sub });
  }
  clearTimeout(idleTimer);
  connect();
  return () => {
    const e = subs.get(key);
    if (!e || --e.refs > 0) return;
    subs.delete(key);
    send({ method: "unsubscribe", subscription: sub });
    if (subs.size === 0) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (subs.size === 0 && ws) {
          gen++;
          ws.close();
          ws = null;
          clearInterval(pingTimer);
          setStatus({ state: "idle" });
        }
      }, IDLE_CLOSE_MS);
    }
  };
}

/** Live candles for coin+interval; calls `cb` for every update of the forming bar. */
export function onCandle(coin: string, interval: CandleInterval, cb: (c: HlCandle) => void): () => void {
  const k = `${coin}:${interval}`;
  let set = candleListeners.get(k);
  if (!set) candleListeners.set(k, (set = new Set()));
  set.add(cb);
  const release = subscribe({ type: "candle", coin, interval });
  return () => {
    set.delete(cb);
    release();
  };
}

/** Switches mainnet/testnet: drops state and reconnects. The UI follows the venue's environment (critique C20). */
export function setHlNetwork(n: HlNetwork) {
  if (n === network) return;
  network = n;
  books.clear();
  trades.clear();
  ctxs.clear();
  mids = {};
  gen++;
  ws?.close();
  ws = null;
  setStatus({ network: n, state: "idle", rttMs: null, reconnects: 0 });
  connect();
}

function subscribeStore(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export const getHlStatus = (): HlStatus => status;
export const getBook = (coin: string): BookView | null => books.get(coin) ?? null;
export const getTrades = (coin: string): WsTrade[] => trades.get(coin) ?? EMPTY;
export const getAssetCtx = (coin: string): PerpsAssetCtx | null => ctxs.get(coin) ?? null;
export const getMids = (): Readonly<Record<string, FastAssetCtx>> => mids;
const EMPTY: WsTrade[] = [];

export function useHlStatus(): HlStatus {
  return useSyncExternalStore(subscribeStore, getHlStatus);
}

/** Order book via the `l2` channel (snapshot then diffs). nSigFigs/mantissa group levels; mantissa needs nSigFigs 5. */
export function useL2Book(coin: string | null, opts: { nSigFigs?: 2 | 3 | 4 | 5; mantissa?: 1 | 2 | 5 } = {}): BookView | null {
  const { nSigFigs, mantissa } = opts;
  useEffect(() => {
    if (!coin) return;
    const sub: HlSub = { type: "l2", c: coin };
    if (nSigFigs) sub.s = nSigFigs;
    if (nSigFigs === 5 && mantissa) sub.m = mantissa;
    return subscribe(sub);
  }, [coin, nSigFigs, mantissa]);
  return useSyncExternalStore(subscribeStore, () => (coin ? getBook(coin) : null));
}

/** Last 40 trades, newest first. Side "B" means the buyer was the aggressor (unverified, see ui.md). */
export function useTrades(coin: string | null): WsTrade[] {
  useEffect(() => (coin ? subscribe({ type: "trades", coin }) : undefined), [coin]);
  return useSyncExternalStore(subscribeStore, () => (coin ? getTrades(coin) : EMPTY));
}

/** Mark, oracle, funding (hourly), open interest, 24h volume and prevDayPx for one perp. */
export function useAssetCtx(coin: string | null): PerpsAssetCtx | null {
  useEffect(() => (coin ? subscribe({ type: "activeAssetCtx", coin }) : undefined), [coin]);
  return useSyncExternalStore(subscribeStore, () => (coin ? getAssetCtx(coin) : null));
}

/** Mark and mid for every market (fastAssetCtxs; allMids is deprecated). */
export function useMids(): Readonly<Record<string, FastAssetCtx>> {
  useEffect(() => subscribe({ type: "fastAssetCtxs" }), []);
  return useSyncExternalStore(subscribeStore, getMids);
}

/** Mid (or mark when the book has no mid) for one coin, as a number. */
export function useMid(coin: string | null): number | null {
  const m = useMids();
  const v = coin ? (m[coin]?.midPx ?? m[coin]?.markPx) : undefined;
  return v ? Number(v) : null;
}

/** Calls `onBar` for each live candle update; the latest callback is always used. */
export function useCandles(coin: string | null, interval: CandleInterval, onBar: (c: HlCandle) => void): void {
  const ref = useRef(onBar);
  ref.current = onBar;
  useEffect(() => (coin ? onCandle(coin, interval, (c) => ref.current(c)) : undefined), [coin, interval]);
}

/** POST to the public info endpoint (1200 weight per minute per IP: cache what you can). */
export async function hlInfo<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(INFO_URL[network], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  if (!res.ok) throw new Error(`hyperliquid info ${res.status}`);
  return (await res.json()) as T;
}

const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60e3, "3m": 180e3, "5m": 300e3, "15m": 900e3, "30m": 1800e3, "1h": 3600e3, "2h": 7200e3, "4h": 14400e3,
  "8h": 28800e3, "12h": 43200e3, "1d": 86400e3, "3d": 259200e3, "1w": 604800e3, "1M": 2592000e3,
};
export const intervalMs = (i: CandleInterval): number => INTERVAL_MS[i];

/** Up to `bars` most recent candles (the API caps a snapshot at 5000). */
export function fetchCandles(coin: string, interval: CandleInterval, bars = 500, endTime = Date.now(), signal?: AbortSignal): Promise<HlCandle[]> {
  const startTime = endTime - Math.min(bars, 5000) * INTERVAL_MS[interval];
  return hlInfo<HlCandle[]>({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }, signal);
}

let metaPromise: Promise<PerpMeta[]> | null = null;
/** Perp universe (szDecimals, maxLeverage), fetched once per page load. */
export function fetchPerpMeta(): Promise<PerpMeta[]> {
  metaPromise ??= hlInfo<{ universe: PerpMeta[] }>({ type: "meta" }).then((m) => m.universe, (e: unknown) => {
    metaPromise = null;
    throw e;
  });
  return metaPromise;
}
