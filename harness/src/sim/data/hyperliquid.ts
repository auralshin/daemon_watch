// Hyperliquid public market data (no key) with a disk cache, so backtests never refetch.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createThrottle } from "../../venues/hyperliquid/info.ts";
import type { Bar } from "../types.ts";

export const INFO_URL = "https://api.hyperliquid.xyz/info";
export const INTERVAL_MS = { "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 } as const;
export type HlInterval = keyof typeof INTERVAL_MS;
export type FundingPoint = { t: number; rateHourly: number };
export type FetchJson = (body: unknown) => Promise<unknown>;
export type Throttle = ReturnType<typeof createThrottle>;
/** `throttle` and `cacheDir` default to the shared budget and disk cache only when the real network is used. */
export type HlDeps = { now: number; fetchJson?: FetchJson; cacheDir?: string; throttle?: Throttle };

const DEFAULT_CACHE = fileURLToPath(new URL("../../../data/cache/", import.meta.url));
const HOUR = 3_600_000;
const CANDLE_PAGE = 5000;
const FUNDING_PAGE = 500;
/** Funding is cached in fixed epoch-aligned blocks, so any range reuses them and a run cut short keeps what it fetched.
 *  499 hourly rows fit one 500-row page, so a block costs one request. */
const FUNDING_BLOCK = (FUNDING_PAGE - 1) * HOUR;
/** Extra weight per N rows returned (Hyperliquid rate-limit docs; same table as venues/hyperliquid/info.ts). */
const PER_ROWS = { candleSnapshot: 60, fundingHistory: 20 } as const;

// The sim's share of the 1200/min per-IP budget; the live info client keeps 1000 of it. A page that would wait longer is shed.
const shared = createThrottle({ perMinute: 200, now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), maxWaitMs: 30_000 });

export const fetchInfo: FetchJson = async (body) => {
  const r = await fetch(INFO_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`hyperliquid info returned ${r.status}`);
  return r.json();
};

async function request(deps: HlDeps, body: { type: keyof typeof PER_ROWS } & Record<string, unknown>): Promise<unknown> {
  const t = deps.throttle ?? (deps.fetchJson ? undefined : shared);
  await t?.take(20);
  let rows: unknown;
  try {
    rows = await (deps.fetchJson ?? fetchInfo)(body);
  } catch (e) {
    if (/\b429\b/.test((e as Error).message)) t?.cooldown(10_000);
    throw e;
  }
  if (Array.isArray(rows)) t?.charge(Math.floor(rows.length / PER_ROWS[body.type]));
  return rows;
}

const num = z.string().max(40).transform(Number).pipe(z.number().finite());
const CandleRows = z.array(z.object({ t: z.number(), T: z.number(), o: num, h: num, l: num, c: num, v: num }));
const FundingRows = z.array(z.object({ fundingRate: num, time: z.number() }));

/** Coin and times become a file name and a request body, so they are checked before use. */
function checkArgs(coin: string, start: number, end: number): void {
  if (!/^[A-Z0-9]{2,10}$/.test(coin)) throw new Error("market must be an ASCII ticker such as ETH");
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) throw new Error("start and end must be integer ms with start < end");
}

function cached<T>(deps: HlDeps, name: string, complete: boolean, load: () => Promise<T>): Promise<T> {
  const dir = deps.cacheDir ?? (deps.fetchJson ? undefined : DEFAULT_CACHE);
  if (!dir) return load();
  const file = join(dir, name);
  if (existsSync(file)) return Promise.resolve(JSON.parse(readFileSync(file, "utf8")) as T);
  return load().then((v) => {
    // A range that reaches into the future is still growing; caching it would freeze a partial set.
    if (complete) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(v));
    }
    return v;
  });
}

/** Closed candles only: candleSnapshot also returns the in-progress candle, which would leak the future. */
export async function hlCandles(coin: string, interval: HlInterval, from: number, to: number, deps: HlDeps): Promise<Bar[]> {
  checkArgs(coin, from, to);
  const step = INTERVAL_MS[interval];
  // Candles start on the grid, so snapping both ends up keeps the same set and a shift inside one bar hits the cache.
  const start = Math.ceil(from / step) * step, end = Math.ceil(to / step) * step;
  if (end <= start) return [];
  return cached(deps, `${coin}-${interval}-${start}-${end}.json`, end + step <= deps.now, async () => {
    const out: Bar[] = [];
    let cursor = start;
    for (let page = 0; page < 50 && cursor < end; page++) {
      const rows = CandleRows.parse(await request(deps, { type: "candleSnapshot", req: { coin, interval, startTime: cursor, endTime: end } }));
      for (const r of rows) {
        if (r.T >= deps.now || r.t < start || r.t >= end) continue;
        if (out.length && r.t <= out[out.length - 1].t) continue;
        out.push({ t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v });
      }
      if (rows.length < CANDLE_PAGE) break;
      cursor = rows[rows.length - 1].t + step;
    }
    return out;
  });
}

export async function hlFunding(coin: string, start: number, end: number, deps: HlDeps): Promise<FundingPoint[]> {
  checkArgs(coin, start, end);
  const out: FundingPoint[] = [];
  for (let b = Math.floor(start / FUNDING_BLOCK) * FUNDING_BLOCK; b < end && b <= deps.now; b += FUNDING_BLOCK) {
    const rows = await cached(deps, `${coin}-funding-${b}.json`, b + FUNDING_BLOCK + HOUR <= deps.now, () => fundingBlock(coin, b, b + FUNDING_BLOCK, deps));
    for (const r of rows) if (r.t >= start && r.t < end && r.t <= deps.now) out.push(r);
  }
  return out;
}

async function fundingBlock(coin: string, start: number, end: number, deps: HlDeps): Promise<FundingPoint[]> {
  const out: FundingPoint[] = [];
  let cursor = start;
  for (let page = 0; page < 4 && cursor < end; page++) {
    const rows = FundingRows.parse(await request(deps, { type: "fundingHistory", coin, startTime: cursor, endTime: end }));
    for (const r of rows) {
      if (r.time < start || r.time >= end || r.time > deps.now) continue;
      if (out.length && r.time <= out[out.length - 1].t) continue;
      out.push({ t: r.time, rateHourly: r.fundingRate });
    }
    if (rows.length < FUNDING_PAGE) break;
    cursor = rows[rows.length - 1].time + 1;
  }
  return out;
}
