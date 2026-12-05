import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createThrottle } from "../../venues/hyperliquid/info.ts";
import { hlCandles, hlFunding } from "./hyperliquid.ts";
import { loadData } from "./load.ts";
import { SYNTHETIC_END } from "./synthetic.ts";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);
const candle = (t: number, px = 3000) => ({ t, T: t + H - 1, s: "ETH", i: "1h", o: String(px), c: String(px), h: String(px + 1), l: String(px - 1), v: "10", n: 5 });

describe("synthetic data", () => {
  const spec = { source: "synthetic" as const, model: "merton" as const, market: "ETH", startPx: 3000, bars: 500, intervalMs: H, drift: 0, vol: 0.6 };
  it("is deterministic per seed, ends before the mandate expires, and keeps OHLC consistent", async () => {
    const a = await loadData(spec, "s", { now: 0 }), b = await loadData(spec, "s", { now: 0 }), c = await loadData(spec, "t", { now: 0 });
    assert.equal(a.hash, b.hash);
    assert.notEqual(a.hash, c.hash);
    assert.equal(a.end, SYNTHETIC_END);
    for (const x of a.bars) assert.ok(x.l <= Math.min(x.o, x.c) && x.h >= Math.max(x.o, x.c) && x.l > 0);
    for (let i = 1; i < a.bars.length; i++) assert.equal(a.bars[i].o, a.bars[i - 1].c);
    assert.ok(a.funding.length >= 499 && a.funding.every((f) => f.t % H === 0));
  });

  it("GBM log returns have about the requested volatility", async () => {
    const d = await loadData({ ...spec, model: "gbm", bars: 20_000 }, "vol", { now: 0 });
    const r = d.bars.slice(1).map((x, i) => Math.log(x.c / d.bars[i].c));
    const m = r.reduce((s, x) => s + x, 0) / r.length;
    const vol = Math.sqrt((r.reduce((s, x) => s + (x - m) ** 2, 0) / (r.length - 1)) * 8760);
    assert.ok(Math.abs(vol - 0.6) < 0.02, `vol ${vol}`);
  });

  it("refuses sizes that would tie up the server", async () => {
    await assert.rejects(loadData({ ...spec, bars: 10_000_000 }, "s", { now: 0 }), /bars/);
  });
});

describe("hyperliquid data", () => {
  it("pages past 5000 candles, drops the in-progress candle, and caches only complete ranges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hl-cache-"));
    const calls: unknown[] = [];
    const end = T0 + 6000 * H;
    const fetchJson = async (body: unknown) => {
      calls.push(body);
      const start = (body as { req: { startTime: number } }).req.startTime;
      const n = Math.min(5000, (end - start) / H + 1);
      return Array.from({ length: n }, (_, i) => candle(start + i * H));
    };
    const now = end + 10 * H;
    const bars = await hlCandles("ETH", "1h", T0, end, { now, fetchJson, cacheDir: dir });
    assert.equal(bars.length, 6000);
    assert.equal(calls.length, 2);
    assert.equal(readdirSync(dir).length, 1);
    await hlCandles("ETH", "1h", T0, end, { now, fetchJson, cacheDir: dir });
    assert.equal(calls.length, 2, "served from cache");

    const live = await hlCandles("ETH", "1h", T0, T0 + 10 * H, { now: T0 + 5 * H + 1, fetchJson: async () => [candle(T0), candle(T0 + 4 * H), candle(T0 + 5 * H)], cacheDir: dir });
    assert.deepEqual(live.map((b) => b.t), [T0, T0 + 4 * H], "the candle still open at now is dropped");
    assert.equal(readdirSync(dir).length, 1, "an open range is not cached");
  });

  it("pages funding history by 500 rows", async () => {
    const end = T0 + 700 * H;
    const fetchJson = async (body: unknown) => {
      const start = (body as { startTime: number }).startTime;
      const first = Math.ceil(start / H) * H;
      return Array.from({ length: Math.min(500, (end - first) / H) }, (_, i) => ({ coin: "ETH", fundingRate: "0.0000125", premium: "0", time: first + i * H }));
    };
    const f = await hlFunding("ETH", T0, end, { now: end + H, fetchJson, cacheDir: mkdtempSync(join(tmpdir(), "hl-f-")) });
    assert.equal(f.length, 700);
    assert.equal(f[0].rateHourly, 0.0000125);
  });

  /** A weight budget on a fake clock that sheds any request that would have to wait. */
  function budget(perMinute: number) {
    let clk = 0;
    const throttle = createThrottle({ perMinute, now: () => clk, sleep: async () => {}, maxWaitMs: 0 });
    return { throttle, advance: (ms: number) => (clk += ms) };
  }

  it("funding pages share the weight budget; a page past it is shed, and a retry resumes from the blocks already cached", async () => {
    const start = T0, end = T0 + 2000 * H;
    const asked: number[] = [];
    const fetchJson = async (body: unknown) => {
      const { startTime, endTime } = body as { startTime: number; endTime: number };
      asked.push(startTime);
      const out = [];
      for (let t = Math.ceil(startTime / H) * H; t < endTime && out.length < 500; t += H) out.push({ coin: "ETH", fundingRate: "0.00001", premium: "0", time: t });
      return out;
    };
    const { throttle, advance } = budget(100);
    const deps = { now: end + 1000 * H, fetchJson, throttle, cacheDir: mkdtempSync(join(tmpdir(), "hl-b-")) };
    await assert.rejects(hlFunding("ETH", start, end, deps), /budget exhausted/);
    assert.ok(asked.length > 0);
    let got: unknown[] | undefined;
    for (let i = 0; i < 10 && !got; i++) {
      advance(60_000);
      got = await hlFunding("ETH", start, end, deps).catch(() => undefined);
    }
    assert.equal(got?.length, 2000);
    assert.equal(new Set(asked).size, asked.length, "no block is fetched twice");
    const n = asked.length;
    assert.equal((await hlFunding("ETH", start + 1, end - 1, deps)).length, 1999);
    assert.equal(asked.length, n, "a different range inside the cached blocks needs no request");
  });

  it("a 429 cools the budget down, so the next page is held back instead of sent", async () => {
    let calls = 0;
    const { throttle } = budget(1000);
    const deps = { now: T0 + 100 * H, throttle, cacheDir: mkdtempSync(join(tmpdir(), "hl-429-")), fetchJson: async () => {
      calls++;
      throw new Error("hyperliquid info returned 429");
    } };
    await assert.rejects(hlCandles("ETH", "1h", T0, T0 + 10 * H, deps), /429/);
    await assert.rejects(hlCandles("ETH", "1h", T0, T0 + 10 * H, deps), /budget exhausted/);
    assert.equal(calls, 1);
  });

  it("a range shifted inside one bar reuses the cached candles", async () => {
    let calls = 0;
    const fetchJson = async (body: unknown) => {
      calls++;
      const { startTime, endTime } = (body as { req: { startTime: number; endTime: number } }).req;
      return Array.from({ length: (endTime - startTime) / H }, (_, i) => candle(startTime + i * H));
    };
    const deps = { now: T0 + 100 * H, fetchJson, cacheDir: mkdtempSync(join(tmpdir(), "hl-snap-")) };
    const a = await hlCandles("ETH", "1h", T0, T0 + 10 * H, deps);
    const b = await hlCandles("ETH", "1h", T0 - H + 1, T0 + 9 * H + 1, deps);
    assert.equal(calls, 1);
    assert.deepEqual(b, a);
    assert.equal(a.length, 10);
  });

  it("an injected fetch with no cacheDir never reaches the shared disk cache", async () => {
    let calls = 0;
    const fetchJson = async () => (calls++, [{ coin: "ZZTEST", fundingRate: "0.0001", premium: "0", time: T0 }]);
    for (let i = 0; i < 2; i++) await hlFunding("ZZTEST", T0, T0 + H, { now: T0 + 5000 * H, fetchJson });
    assert.equal(calls, 2);
  });

  it("rejects a market that is not a plain ticker, before any file or network use", async () => {
    let called = false;
    const fetchJson = async () => {
      called = true;
      return [];
    };
    await assert.rejects(hlCandles("../../etc", "1h", T0, T0 + H, { now: T0 + 2 * H, fetchJson, cacheDir: tmpdir() }), /ticker/);
    await assert.rejects(hlCandles("ETH", "1h", T0 + H, T0, { now: T0 + 2 * H, fetchJson, cacheDir: tmpdir() }), /start < end/);
    assert.equal(called, false);
  });

  it("rejects a malformed venue response instead of trading on it", async () => {
    const fetchJson = async () => [{ ...candle(T0), o: "not-a-number" }];
    await assert.rejects(hlCandles("ETH", "1h", T0, T0 + 2 * H, { now: T0, fetchJson, cacheDir: mkdtempSync(join(tmpdir(), "hl-bad-")) }));
  });
});
