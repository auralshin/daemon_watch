import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createInfoClient, createThrottle } from "./info.ts";

type Body = { type: string } & Record<string, unknown>;
function fakeFetch(respond: (b: Body, n: number) => unknown, status = 200) {
  const calls: Body[] = [];
  const f = (async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as Body;
    calls.push(b);
    const json = respond(b, calls.length);
    return { ok: status >= 200 && status < 300, status, json: async () => json } as Response;
  }) as unknown as typeof fetch;
  return { f, calls };
}
const meta = (names: string[]) => ({ universe: names.map((name, i) => ({ name, szDecimals: 4 - Math.min(i, 3), maxLeverage: 25 })) });

describe("info client", () => {
  it("serves repeat reads from a short TTL cache and dedupes in-flight requests", async () => {
    let t = 0;
    const { f, calls } = fakeFetch(() => ({ coin: "ETH", time: 1, levels: [[{ px: "2999.9", sz: "1", n: 1 }], [{ px: "3000.1", sz: "2", n: 1 }]] }));
    const info = createInfoClient({ network: "mainnet", fetch: f, now: () => t });
    const [a, b] = await Promise.all([info.l2Book("ETH"), info.l2Book("ETH")]);
    assert.equal(calls.length, 1);
    assert.deepEqual(a, b);
    assert.deepEqual(a.asks, [{ px: 3000.1, sz: 2 }]);
    t = 999;
    await info.l2Book("ETH");
    assert.equal(calls.length, 1);
    t = 1000;
    await info.l2Book("ETH");
    assert.equal(calls.length, 2);
  });

  it("resolves asset indices from meta and refuses a mid-session remap", async () => {
    let t = 0;
    const { f } = fakeFetch((_b, n) => meta(n === 1 ? ["BTC", "ETH"] : ["ETH", "BTC"]));
    const info = createInfoClient({ network: "testnet", fetch: f, now: () => t });
    assert.equal((await info.market("ETH")).index, 1);
    await assert.rejects(info.market("DOGE"), /no perp named DOGE/);
    t = 60_000;
    await assert.rejects(info.market("ETH"), /moved from 1 to 0 mid-session/);
  });

  it("fails closed on malformed numbers", async () => {
    const { f } = fakeFetch(() => ({ coin: "ETH", time: 1, levels: [[{ px: "NaN", sz: "1" }], []] }));
    await assert.rejects(createInfoClient({ network: "mainnet", fetch: f }).l2Book("ETH"), /bad bid px/);
  });

  it("does not cache failures, and backs off after a 429", async () => {
    const { f, calls } = fakeFetch(() => ({}), 429);
    const info = createInfoClient({ network: "mainnet", fetch: f, now: () => 0, maxWaitMs: 1000 });
    await assert.rejects(info.allMids(), /429/);
    await assert.rejects(info.allMids(), /budget exhausted/);
    assert.equal(calls.length, 1, "nothing is sent during the cooldown");
  });

  it("pages funding history past the 500-row cap", async () => {
    const { f, calls } = fakeFetch((b) => {
      const start = b.startTime as number;
      const n = start === 0 ? 500 : 3;
      return Array.from({ length: n }, (_, i) => ({ coin: "ETH", fundingRate: "0.0000125", premium: "0", time: start + i }));
    });
    const rows = await createInfoClient({ network: "mainnet", fetch: f, now: () => 0 }).fundingHistory("ETH", 0);
    assert.equal(rows.length, 503);
    assert.equal(calls[1].startTime, 500);
  });
});

describe("weight throttle", () => {
  it("waits for refill when the wait is short and sheds the caller when it is long", async () => {
    let t = 0;
    const slept: number[] = [];
    const th = createThrottle({ perMinute: 120, now: () => t, sleep: async (ms) => void slept.push(ms), maxWaitMs: 15_000 });
    await th.take(120);
    await th.take(10); // 10 weight at 2/s = 5 s
    assert.deepEqual(slept, [5000]);
    await assert.rejects(th.take(30), /budget exhausted/); // 40 weight of debt = 20 s
    t = 15_000; // refilled to 20 of the 30 needed
    await th.take(30);
    assert.deepEqual(slept, [5000, 5000]);
  });
});
