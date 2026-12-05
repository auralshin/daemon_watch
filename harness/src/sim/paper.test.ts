import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../core/mandate.ts";
import type { PaperConfig, Strategy } from "./types.ts";
import { pickInterval, startPaper } from "./paper.ts";

const mandate = loadMandate(new URL("../../mandate.json", import.meta.url));
const H = 3_600_000;
const flush = () => new Promise((r) => setImmediate(r));

describe("paper trading", () => {
  it("picks the largest candle interval that fits", () => {
    assert.equal(pickInterval(90 * 60_000), "1h");
    assert.equal(pickInterval(60_000), "1m");
    assert.throws(() => pickInterval(1000));
  });

  /** Fake Hyperliquid: hourly candles opening at 3000 + (hours since T0), funding rows every hour, both only up to `now()`. */
  const T0 = Date.UTC(2026, 10, 1, 12);
  function fakeHl(now: () => number, requests: string[] = []) {
    return async (body: unknown) => {
      const b = body as { type: string; req?: { startTime: number; endTime: number }; startTime?: number; endTime?: number };
      requests.push(b.type);
      const out = [];
      if (b.type === "fundingHistory") {
        for (let t = Math.ceil(b.startTime! / H) * H; t <= Math.min(b.endTime!, now()) && out.length < 500; t += H) out.push({ coin: "ETH", fundingRate: "0.0001", premium: "0", time: t });
        return out;
      }
      // Includes the candle still open at `now`; the loader must drop it.
      for (let t = Math.ceil(b.req!.startTime / H) * H; t <= Math.min(b.req!.endTime, now()); t += H) {
        const px = 3000 + (t - T0) / H;
        out.push({ t, T: t + H - 1, s: "ETH", i: "1h", o: String(px), c: String(px + 1), h: String(px + 2), l: String(px - 1), v: "100", n: 1 });
      }
      return out;
    };
  }
  const buyer: Strategy = {
    id: "t-buy", name: "t", description: "t", kind: "trend", defaults: {}, warmup: 2,
    onEvent: (ev) => (ev.kind === "bar" ? [{ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.3", orderType: "ioc" }] : []),
  };
  const cfg: PaperConfig = { seed: "p", strategy: "t-buy", market: "ETH", intervalMs: H, initialCashUsd: 50_000, feesBps: { taker: 4.5, maker: 1.5 }, enforceMandate: true };

  it("warms up on history without trading, then trades live bars through the real gates", async () => {
    let now = T0;
    const requests: string[] = [];
    let tick: () => void = () => {};
    const updates: number[] = [];
    const h = startPaper(cfg, (x) => updates.push(x.snapshot().equity.length), { strategy: buyer, mandate, clock: { now: () => now }, fetchJson: fakeHl(() => now, requests), every: (fn) => ((tick = fn), () => (tick = () => {})) });
    await flush();
    assert.equal(h.snapshot().trades.length, 0, "no trades on warm-up history");
    assert.equal(h.snapshot().equity.length, 1);

    for (let i = 0; i < 2; i++) {
      now += H;
      tick();
      await flush();
    }
    const s = h.snapshot();
    assert.equal(s.running, true);
    assert.equal(s.error, undefined);
    assert.equal(s.equity.length, 3);
    assert.ok(s.trades.some((x) => x.status === "executed" && x.px! > 0), JSON.stringify(s.trades[0]));
    assert.ok(s.metrics.fundingUsd > 0, "hourly funding applied to the long");
    assert.ok(requests.includes("fundingHistory"));
    assert.ok(updates.length >= 2);

    h.stop();
    assert.equal(h.snapshot().running, false);
  });

  it("after a gap, the missed bars are warm-up only and the pre-gap intent is dropped; trading resumes at current prices", async () => {
    let now = T0;
    let tick: () => void = () => {};
    const h = startPaper(cfg, undefined, { strategy: buyer, mandate, clock: { now: () => now }, fetchJson: fakeHl(() => now), every: (fn) => ((tick = fn), () => {}) });
    await flush();
    now += H;
    tick();
    await flush();
    assert.equal(h.snapshot().trades.length, 0, "the first live bar only decides");

    now += 120 * H;
    tick();
    await flush();
    assert.equal(h.snapshot().equity.length, 3);
    assert.equal(h.snapshot().trades.length, 0, "nothing fills on the missed bars or on the intent decided before them");

    now += H;
    tick();
    await flush();
    const s = h.snapshot();
    assert.equal(s.trades.length, 1);
    const open = 3000 + (now - H - T0) / H;
    assert.ok(Math.abs(s.trades[0].px! / open - 1) < 0.001, `filled at ${s.trades[0].px}, bar open ${open}`);
    h.stop();
  });

  it("session ids are random, not derived from the clock", () => {
    const deps = { strategy: buyer, mandate, clock: { now: () => T0 }, fetchJson: async () => [], every: () => () => {} };
    const a = startPaper(cfg, undefined, deps), b = startPaper(cfg, undefined, deps);
    assert.match(a.id, /^paper-[0-9a-f]{16}$/);
    assert.notEqual(a.id, b.id);
    a.stop();
    b.stop();
  });

  it("keeps running and reports the error when the venue is down", async () => {
    let tick: () => void = () => {};
    const buyer: Strategy = { id: "t", name: "t", description: "t", kind: "trend", defaults: {}, warmup: 0, onEvent: () => [] };
    const h = startPaper({ seed: "p", strategy: "t", market: "ETH", intervalMs: H, initialCashUsd: 1000, feesBps: { taker: 0, maker: 0 }, enforceMandate: true }, undefined, {
      strategy: buyer, mandate, clock: { now: () => Date.UTC(2026, 10, 1) },
      fetchJson: async () => {
        throw new Error("hyperliquid info returned 502");
      },
      every: (fn) => ((tick = fn), () => {}),
    });
    await flush();
    assert.match(h.snapshot().error ?? "", /502/);
    assert.equal(h.snapshot().running, true);
    tick();
    h.stop();
  });
});
