import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { addPaper, clientIp, createLimiter, createUsage, isJsonType, isLocalCaller, sendFrame, trimRun } from "./edge.ts";
import type { PipelineResult } from "../core/types.ts";
import type { PaperHandle, RunResult } from "../sim/types.ts";

describe("createLimiter", () => {
  it("does not let one IP's refused requests use up everyone's hourly budget", () => {
    const l = createLimiter(() => 0);
    const caps = { perMinute: 3, perHour: 30 };
    const passed = Array.from({ length: 30 }, () => l.over("agent", "6.6.6.6", caps)).filter((x) => !x).length;
    assert.equal(passed, 3);
    assert.equal(l.over("agent", "1.2.3.4", caps), false);
  });
});

describe("clientIp", () => {
  const req = (xff?: string) => ({ headers: xff ? { "x-forwarded-for": xff } : {}, socket: { remoteAddress: "127.0.0.1" } }) as never;
  it("ignores X-Forwarded-For unless a proxy is trusted", () => {
    assert.equal(clientIp(req("9.9.9.9"), false), "127.0.0.1");
    assert.equal(clientIp(req("1.1.1.1, 7.7.7.7"), true), "7.7.7.7");
    assert.equal(clientIp(req(), true), "127.0.0.1");
  });
});

describe("request guards", () => {
  it("treats only a loopback socket without proxy headers as a local caller", () => {
    const req = (remoteAddress?: string, headers = {}) => ({ headers, socket: { remoteAddress } }) as never;
    for (const a of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) assert.equal(isLocalCaller(req(a)), true, a);
    for (const a of ["172.17.0.1", "::ffff:10.0.0.1", "", undefined]) assert.equal(isLocalCaller(req(a)), false, String(a));
    assert.equal(isLocalCaller(req("127.0.0.1", { "x-forwarded-for": "8.8.8.8" })), false, "behind a local proxy or tunnel");
    assert.equal(isLocalCaller(req("127.0.0.1", { forwarded: "for=8.8.8.8" })), false);
  });
  it("accepts only an application/json body type", () => {
    for (const t of ["application/json", "application/json; charset=utf-8", "Application/JSON"]) assert.equal(isJsonType(t), true, t);
    for (const t of ["text/plain", "application/jsonx", "multipart/form-data", undefined]) assert.equal(isJsonType(t), false, String(t));
  });
});

describe("trimRun", () => {
  it("keeps a 50,000-bar result bounded, with the first and last points and the true intent count", () => {
    const series = Array.from({ length: 50_001 }, (_, i) => ({ t: i, v: i }));
    const trades = Array.from({ length: 5000 }, (_, i) => ({ t: i }) as RunResult["trades"][number]);
    const r = trimRun({ equity: series, drawdown: series, baseline: series, trades } as RunResult);
    for (const s of [r.equity, r.drawdown, r.baseline!]) {
      assert.ok(s.length <= 2000, String(s.length));
      assert.deepEqual([s[0].t, s.at(-1)!.t], [0, 50_000]);
    }
    assert.equal(r.trades.length, 1000);
    assert.equal(r.trades[0].t, 4000);
    assert.equal(r.tradesTotal, 5000);
  });
});

describe("sendFrame", () => {
  it("drops a stream client that has stopped reading instead of buffering more", () => {
    const fake = (writableLength: number) => ({ res: { writableLength, written: [] as string[], destroyed: false, write(s: string) { this.written.push(s); }, destroy() { this.destroyed = true; } } });
    const ok = fake(10);
    const stuck = fake(2_000_000);
    const clients = new Set([ok, stuck]);
    for (const c of [...clients]) sendFrame(clients, c, "data: x\n\n");
    assert.deepEqual(ok.res.written, ["data: x\n\n"]);
    assert.deepEqual([stuck.res.written.length, stuck.res.destroyed, clients.has(stuck)], [0, true, false]);
  });
});

describe("addPaper", () => {
  const handle = (id: string) => {
    let running = true;
    return { id, stop: () => (running = false), snapshot: () => ({ equity: [], trades: [], metrics: {} as never, running }) } satisfies PaperHandle;
  };
  it("never evicts a running session, and stops every session after its lifetime", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const map = new Map<string, PaperHandle>();
      const a = handle("a");
      addPaper(map, a, 20, 7_200_000);
      for (let i = 0; i < 25; i++) {
        const h = handle(`s${i}`);
        addPaper(map, h, 20, 7_200_000);
        h.stop();
      }
      assert.ok(map.has("a"));
      assert.equal(map.size, 20);
      mock.timers.tick(7_200_000);
      assert.equal(a.snapshot().running, false);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("createUsage", () => {
  const res = (over: Partial<PipelineResult>): PipelineResult => ({ status: "executed", gates: [{ n: 1, name: "schema", pass: true, detail: "" }, { n: 2, name: "rate limit", pass: true, detail: "" }], ...over });
  it("counts the busiest actor's executes past gate 2, and a zero-notional cancel keeps the last trade size", () => {
    const u = createUsage();
    u.add(res({ action: { venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.02", orderType: "ioc" }, usdNotional: 32.8 }), "a", 0);
    u.add(res({ action: { venue: "hyperliquid", type: "cancel", market: "ETH", cloid: "0x" }, usdNotional: 0 }), "a", 0);
    u.add(res({ status: "rejected", gates: [{ n: 1, name: "schema", pass: false, detail: "bad" }] }), "b", 0);
    u.add(res({ status: "rejected", gates: [{ n: 1, name: "schema", pass: true, detail: "" }, { n: 2, name: "rate limit", pass: true, detail: "" }, { n: 3, name: "policy", pass: false, detail: "no" }] }), "c", 0);
    const v = u.view(1000);
    assert.equal(v.actionsLastMinute, 2);
    assert.equal(v.tradeUsd("hyperliquid"), 32.8);
    assert.equal(v.turnoverUsd, 32.8);
    assert.equal(u.view(61_000).actionsLastMinute, 0);
  });
});
