// Read-only Hyperliquid /info client: short TTL cache with in-flight dedupe, and a weight-aware throttle
// under the 1200/min per-IP budget. One attempt per call, no retries: callers fail closed instead.
import type { Network } from "./signing.ts";

export const API_URL: Record<Network, string> = { mainnet: "https://api.hyperliquid.xyz", testnet: "https://api.hyperliquid-testnet.xyz" };

export type Level = { px: number; sz: number };
export type Book = { coin: string; time: number; bids: Level[]; asks: Level[] };
export type MarketInfo = { name: string; index: number; szDecimals: number; maxLeverage: number; onlyIsolated: boolean; delisted: boolean };
export type MarketCtx = { markPx: number; oraclePx: number; midPx: number | null; funding: number };
export type HlPosition = {
  coin: string;
  szi: number;
  entryPx: number;
  marginUsed: number;
  leverage: { type: "cross" | "isolated"; value: number };
  liquidationPx: number | null;
  maxLeverage: number;
};
export type AccountState = { accountValue: number; withdrawable: number; positions: HlPosition[] };
export type OpenOrder = { coin: string; limitPx: number; oid: number; side: "A" | "B"; sz: number; timestamp: number };
/** `status` is the order's status (open, filled, canceled, ...) or "unknownOid". */
export type OrderStatus = { status: string; oid?: number; cloid?: string; sz?: number; origSz?: number; limitPx?: number };
export type FundingRow = { coin: string; fundingRate: number; premium: number; time: number };
export type Candle = { t: number; T: number; o: number; h: number; l: number; c: number; v: number; n: number };
export type CandleInterval = "1m" | "3m" | "5m" | "15m" | "30m" | "1h" | "2h" | "4h" | "8h" | "12h" | "1d" | "3d" | "1w" | "1M";

export interface InfoClient {
  network: Network;
  /** Perp asset by name. Indices come from meta and are pinned: a mid-session remap throws. */
  market(coin: string): Promise<MarketInfo>;
  marketCtx(coin: string): Promise<MarketCtx>;
  allMids(): Promise<Record<string, number>>;
  l2Book(coin: string): Promise<Book>;
  clearinghouseState(user: string): Promise<AccountState>;
  openOrders(user: string): Promise<OpenOrder[]>;
  orderStatus(user: string, oidOrCloid: number | string): Promise<OrderStatus>;
  /** Pages through the 500-row cap. */
  fundingHistory(coin: string, startTime: number, endTime?: number): Promise<FundingRow[]>;
  candleSnapshot(coin: string, interval: CandleInterval, startTime: number, endTime: number): Promise<Candle[]>;
}

// Weights from the rate-limit docs; extra weight per N returned items where noted.
const WEIGHT: Record<string, { base: number; per?: number; ttl: number }> = {
  meta: { base: 20, ttl: 60_000 },
  metaAndAssetCtxs: { base: 20, ttl: 5_000 },
  allMids: { base: 2, ttl: 2_000 },
  l2Book: { base: 2, ttl: 1_000 },
  clearinghouseState: { base: 2, ttl: 2_000 },
  openOrders: { base: 20, ttl: 2_000 },
  orderStatus: { base: 2, ttl: 0 },
  fundingHistory: { base: 20, per: 20, ttl: 60_000 },
  candleSnapshot: { base: 20, per: 60, ttl: 60_000 },
};

/** Token bucket in request weight. Reservations may go negative; a caller that would wait past maxWaitMs is shed. */
export function createThrottle(opts: { perMinute: number; now: () => number; sleep: (ms: number) => Promise<void>; maxWaitMs: number }) {
  const rate = opts.perMinute / 60_000;
  let tokens = opts.perMinute;
  let last = opts.now();
  let blockedUntil = 0;
  const refill = () => {
    const t = opts.now();
    tokens = Math.min(opts.perMinute, tokens + (t - last) * rate);
    last = t;
    return t;
  };
  return {
    async take(weight: number): Promise<void> {
      const t = refill();
      const wait = Math.max(blockedUntil - t, (weight - tokens) / rate, 0);
      if (wait > opts.maxWaitMs) throw new Error(`hyperliquid info budget exhausted; retry in ${Math.ceil(wait / 1000)}s`);
      tokens -= weight;
      if (wait > 0) await opts.sleep(wait);
    },
    /** Weight known only after the response (per-item surcharges). */
    charge(weight: number): void {
      refill();
      tokens -= weight;
    },
    /** After a 429: stop sending for a jittered cooldown so the venue limit can recover. */
    cooldown(ms: number): void {
      blockedUntil = refill() + ms / 2 + Math.random() * (ms / 2);
      tokens = Math.min(tokens, 0);
    },
    available: () => (refill(), tokens),
  };
}

function num(v: unknown, what: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) throw new Error(`hyperliquid returned a bad ${what}`);
  return n;
}
const levels = (rows: unknown, what: string): Level[] =>
  (Array.isArray(rows) ? rows : []).map((l: { px: unknown; sz: unknown }) => ({ px: num(l.px, `${what} px`), sz: num(l.sz, `${what} sz`) }));

type RawAsset = { name: string; szDecimals: number; maxLeverage: number; onlyIsolated?: boolean; marginMode?: string; isDelisted?: boolean };

export function createInfoClient(opts: {
  network: Network;
  fetch?: typeof fetch;
  /** Monotonic milliseconds for TTLs and the throttle; never the wall clock. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  weightPerMinute?: number;
  maxWaitMs?: number;
  timeoutMs?: number;
}): InfoClient {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? (() => performance.now());
  const timeoutMs = opts.timeoutMs ?? 5_000;
  // 1000 of the venue's 1200 leaves room for the browser, which reads the same API from the same IP in a local demo.
  const throttle = createThrottle({
    perMinute: opts.weightPerMinute ?? 1000,
    now,
    sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    maxWaitMs: opts.maxWaitMs ?? 5_000,
  });
  const cache = new Map<string, { at: number; p: Promise<unknown> }>();
  const pinned = new Map<string, number>();

  async function post(body: { type: string } & Record<string, unknown>): Promise<unknown> {
    const w = WEIGHT[body.type];
    await throttle.take(w.base);
    const res = await doFetch(`${API_URL[opts.network]}/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) {
      throttle.cooldown(10_000);
      throw new Error("hyperliquid info rate-limited (429)");
    }
    if (!res.ok) throw new Error(`hyperliquid info ${body.type} HTTP ${res.status}`);
    const json: unknown = await res.json();
    if (w.per && Array.isArray(json)) throttle.charge(Math.floor(json.length / w.per));
    return json;
  }

  function cached<T>(body: { type: string } & Record<string, unknown>, load: () => Promise<T> = () => post(body) as Promise<T>): Promise<T> {
    const ttl = WEIGHT[body.type].ttl;
    if (ttl === 0) return load();
    const key = JSON.stringify(body);
    const t = now();
    const hit = cache.get(key);
    if (hit && t - hit.at < ttl) return hit.p as Promise<T>;
    if (cache.size > 500) for (const [k, v] of cache) if (t - v.at >= WEIGHT[JSON.parse(k).type].ttl) cache.delete(k);
    const p = load();
    cache.set(key, { at: t, p });
    p.catch(() => cache.get(key)?.p === p && cache.delete(key));
    return p;
  }

  function checkPins(universe: RawAsset[]): void {
    universe.forEach((a, i) => {
      const was = pinned.get(a.name);
      if (was === undefined) pinned.set(a.name, i);
      else if (was !== i) throw new Error(`hyperliquid asset index for ${a.name} moved from ${was} to ${i} mid-session; refusing to trade`);
    });
  }

  async function universe(): Promise<RawAsset[]> {
    const m = (await cached({ type: "meta" })) as { universe?: RawAsset[] };
    if (!Array.isArray(m?.universe)) throw new Error("hyperliquid meta has no universe");
    checkPins(m.universe);
    return m.universe;
  }

  return {
    network: opts.network,

    async market(coin) {
      const u = await universe();
      const index = u.findIndex((a) => a.name === coin);
      if (index < 0) throw new Error(`hyperliquid has no perp named ${coin}`);
      const a = u[index];
      return {
        name: a.name,
        index,
        szDecimals: num(a.szDecimals, "szDecimals"),
        maxLeverage: num(a.maxLeverage, "maxLeverage"),
        onlyIsolated: !!a.onlyIsolated || a.marginMode === "strictIsolated" || a.marginMode === "noCross",
        delisted: !!a.isDelisted,
      };
    },

    async marketCtx(coin) {
      const r = (await cached({ type: "metaAndAssetCtxs" })) as [{ universe: RawAsset[] }, Record<string, unknown>[]];
      if (!Array.isArray(r) || !Array.isArray(r[0]?.universe) || !Array.isArray(r[1])) throw new Error("hyperliquid metaAndAssetCtxs malformed");
      checkPins(r[0].universe);
      const i = r[0].universe.findIndex((a) => a.name === coin);
      const c = r[1][i];
      if (i < 0 || !c) throw new Error(`hyperliquid has no context for ${coin}`);
      return {
        markPx: num(c.markPx, "markPx"),
        oraclePx: num(c.oraclePx, "oraclePx"),
        midPx: c.midPx == null ? null : num(c.midPx, "midPx"),
        funding: num(c.funding, "funding"),
      };
    },

    async allMids() {
      const r = (await cached({ type: "allMids" })) as Record<string, string>;
      return Object.fromEntries(Object.entries(r ?? {}).map(([k, v]) => [k, num(v, `${k} mid`)]));
    },

    async l2Book(coin) {
      const r = (await cached({ type: "l2Book", coin })) as { coin: string; time: number; levels: unknown[] };
      if (!Array.isArray(r?.levels)) throw new Error(`hyperliquid l2Book ${coin} malformed`);
      return { coin, time: num(r.time, "book time"), bids: levels(r.levels[0], "bid"), asks: levels(r.levels[1], "ask") };
    },

    async clearinghouseState(user) {
      const r = (await cached({ type: "clearinghouseState", user: user.toLowerCase() })) as {
        assetPositions: { position: Record<string, any> }[];
        marginSummary: { accountValue: string };
        withdrawable: string;
      };
      return {
        accountValue: num(r?.marginSummary?.accountValue, "accountValue"),
        withdrawable: num(r?.withdrawable, "withdrawable"),
        positions: (r.assetPositions ?? []).map(({ position: p }) => ({
          coin: String(p.coin),
          szi: num(p.szi, "szi"),
          entryPx: num(p.entryPx, "entryPx"),
          marginUsed: num(p.marginUsed, "marginUsed"),
          leverage: { type: p.leverage?.type === "cross" ? "cross" : "isolated", value: num(p.leverage?.value, "leverage") },
          liquidationPx: p.liquidationPx == null ? null : num(p.liquidationPx, "liquidationPx"),
          maxLeverage: num(p.maxLeverage, "maxLeverage"),
        })),
      };
    },

    async openOrders(user) {
      const r = (await cached({ type: "openOrders", user: user.toLowerCase() })) as Record<string, unknown>[];
      return (r ?? []).map((o) => ({
        coin: String(o.coin),
        limitPx: num(o.limitPx, "limitPx"),
        oid: num(o.oid, "oid"),
        side: o.side === "A" ? "A" : "B",
        sz: num(o.sz, "sz"),
        timestamp: num(o.timestamp, "timestamp"),
      }));
    },

    async orderStatus(user, oid) {
      const r = (await cached({ type: "orderStatus", user: user.toLowerCase(), oid })) as { status: string; order?: { status: string; order: Record<string, unknown> } };
      if (r?.status !== "order" || !r.order) return { status: "unknownOid" };
      const o = r.order.order;
      return { status: r.order.status, oid: num(o.oid, "oid"), cloid: o.cloid as string | undefined, sz: num(o.sz, "sz"), origSz: num(o.origSz ?? o.sz, "origSz"), limitPx: num(o.limitPx, "limitPx") };
    },

    fundingHistory(coin, startTime, endTime) {
      const body = { type: "fundingHistory", coin, startTime, endTime };
      return cached(body, async () => {
        const out: FundingRow[] = [];
        for (let start = startTime; ; ) {
          const rows = (await post({ ...body, startTime: start })) as Record<string, unknown>[];
          for (const f of rows) out.push({ coin, fundingRate: num(f.fundingRate, "fundingRate"), premium: num(f.premium, "premium"), time: num(f.time, "time") });
          if (rows.length < 500) return out;
          start = out[out.length - 1].time + 1;
        }
      });
    },

    async candleSnapshot(coin, interval, startTime, endTime) {
      const r = (await cached({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } })) as Record<string, unknown>[];
      return (r ?? []).map((c) => ({
        t: num(c.t, "t"), T: num(c.T, "T"), o: num(c.o, "o"), h: num(c.h, "h"), l: num(c.l, "l"), c: num(c.c, "c"), v: num(c.v, "v"), n: num(c.n, "n"),
      }));
    },
  };
}
