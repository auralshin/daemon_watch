import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PipelineResult } from "../core/types.ts";
import { sessionStore } from "../agent/store.ts";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, type Abi } from "viem";
import registryAbi from "../../abi/MandateRegistry.json" with { type: "json" };
import { agentRunAllowed, approvePage, cachedRead, createAnalytics, linkToken, openOrdersView, resumeBlocked, sessionEntries, sessionList, watchView } from "./serve-api.ts";

const gate = (n: number, name: string, pass = true) => ({ n, name, pass, detail: `${name} ${pass ? "ok" : "failed"}` });
const swap = { venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "100" } as const;

describe("analytics", () => {
  it("counts executed rejections by venue and first failed gate, feed layers, and slippage drift from the fill", () => {
    const a = createAnalytics(["uniswap-v4"]);
    const rejected = (n: number, name: string): PipelineResult => ({ status: "rejected", gates: [gate(1, "schema"), gate(n, name, false)], action: swap });
    a.add(rejected(3, "policy"), { venue: "uniswap-v4" }, 1);
    a.add(rejected(3, "policy"), swap, 2);
    a.add({ status: "rejected", gates: [gate(1, "schema", false)] }, { venue: "not a venue!" }, 3);
    a.add({ status: "executed", gates: [gate(5, "build"), gate(8, "reconcile")], action: swap, fill: { amountOut: "0.0495", driftBps: 100 } }, swap, 4);
    a.add({ status: "executed", gates: [], action: swap, fill: { amountOut: "1" } }, swap, 5);
    const v = a.view([{ layer: "harness gate 3 (policy)" }, { layer: "harness gate 3 (policy)" }, { layer: "approval queue" }, {}]);
    assert.deepEqual(v.gateRejections, [{ gate: 3, name: "policy", venue: "uniswap-v4", count: 2 }, { gate: 1, name: "schema", venue: "(other)", count: 1 }]);
    assert.deepEqual(v.layers, [{ layer: "harness gate 3 (policy)", count: 2 }, { layer: "approval queue", count: 1 }]);
    assert.equal(v.slippage.length, 1);
    const s = v.slippage[0];
    // The row is named by what was traded, not by the build step's calldata note.
    assert.deepEqual([s.t, s.venue, s.summary, s.actual, s.driftBps], [4, "uniswap-v4", "swap 100 USDC -> WETH on uniswap-v4", 0.0495, 100]);
    assert.ok(Math.abs(s.expected - 0.05) < 1e-12);
    assert.deepEqual(v.rejections, v.gateRejections);
    assert.deepEqual(v.fills[0], { venue: "uniswap-v4", at: 4, summary: "swap 100 USDC -> WETH on uniswap-v4", simulated: s.expected, reconciled: 0.0495, driftBps: 100 });
  });
});

describe("saved sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "mandate-sessions-"));
  let t = 1_000;
  const store = sessionStore(dir, { now: () => t++ });
  const id = store.newId();
  store.append(id, { role: "user", text: "rebalance 10% into ETH" }, { provider: "anthropic", model: "claude-opus-5-5" });
  store.append(id, { role: "assistant", text: "done: swapped 500 USDC" });

  it("lists sessions with when they started, the model, the turn count and the last message", () => {
    const [s] = sessionList(dir);
    assert.deepEqual([s.id, s.startedAt, s.model, s.turns, s.lastMessage], [id, 1_000, "claude-opus-5-5", 2, "done: swapped 500 USDC"]);
    assert.deepEqual([s.createdAt, s.messages, s.title], [1_000, 2, "rebalance 10% into ETH"]);
  });

  it("returns one session's entries with their times, and refuses ids that are not session ids", () => {
    const s = sessionEntries(dir, id);
    assert.deepEqual(s.entries, [{ t: 1_001, role: "user", text: "rebalance 10% into ETH" }, { t: 1_002, role: "assistant", text: "done: swapped 500 USDC" }]);
    assert.deepEqual(s.turns, [{ role: "user", text: "rebalance 10% into ETH" }, { role: "assistant", text: "done: swapped 500 USDC" }]);
    assert.throws(() => sessionEntries(dir, "../auth"), /not a session id/);
    writeFileSync(join(dir, "aaaaaaaaaaaa.jsonl"), "not json\n");
    assert.throws(() => sessionEntries(dir, "aaaaaaaaaaaa"), /no readable header/);
  });
});

describe("agent runs", () => {
  it("need the agent token whenever a run can trade for real or reach mainnet", () => {
    const ok = (dryRun: boolean, allowMainnet: boolean, token: string, sent: string) => agentRunAllowed({ dryRun, allowMainnet, agentToken: token, adminToken: "" }, (t) => !!t && t === sent);
    assert.equal(ok(true, false, "", ""), true);
    assert.equal(ok(false, false, "", ""), false);
    assert.equal(ok(false, false, "tok", ""), false);
    assert.equal(ok(false, false, "tok", "tok"), true);
    assert.equal(ok(true, true, "tok", "nope"), false);
  });

  it("accept the admin token too, since it already executes trades from the ticket", () => {
    const ok = (agentToken: string, adminToken: string, sent: string) => agentRunAllowed({ dryRun: false, allowMainnet: false, agentToken, adminToken }, (t) => !!t && t === sent);
    assert.equal(ok("", "adm", "adm"), true);
    assert.equal(ok("tok", "adm", "adm"), true);
    assert.equal(ok("tok", "adm", "nope"), false);
    assert.equal(ok("", "", ""), false);
  });
});

describe("cached state", () => {
  it("serves one read per ttl, and never a value from before a write once the write is done", async () => {
    let paused = true;
    let reads = 0;
    let t = 0;
    const state = cachedRead(async () => (reads++, paused), 3000, () => t);
    assert.equal(await state.get(), true);
    assert.equal(await state.get(), true);
    assert.equal(reads, 1);
    // A browser poll lands while the resume transaction is still pending and caches "paused".
    await state.write(async () => {
      assert.equal(await state.get(), true);
      paused = false;
    });
    assert.equal(await state.get(), false);
    t = 3000;
    paused = true;
    assert.equal(await state.get(), true);
  });
});

describe("open orders", () => {
  it("lists what each venue reports now, tagged with the venue; venues without an order book are skipped", async () => {
    const order = { cloid: `0x${"ab".repeat(16)}`, market: "ETH", side: "buy", px: 2900, size: 0.5 };
    const adapters = { "aave-v3": {}, hyperliquid: { openOrders: async () => [order] } };
    assert.deepEqual(await openOrdersView(adapters), { orders: [{ venue: "hyperliquid", ...order }] });
  });
  it("fails when a venue cannot answer, so an empty list always means no orders", async () => {
    await assert.rejects(openOrdersView({ hyperliquid: { openOrders: async () => Promise.reject(new Error("venue down")) } }), /venue down/);
  });
});

describe("watch status", () => {
  it("answers configured: false, not an error, while watch mode is off", () => {
    assert.deepEqual(watchView(undefined), { configured: false });
    assert.deepEqual(watchView({ status: () => ({ running: true }) }), { running: true });
  });
});

describe("approval link page", () => {
  it("escapes every value and only POSTs the decision", () => {
    const html = approvePage({ title: "Approve <b>this</b>?", lines: ['swap "1" <script>'], token: 'a"b', decision: "approved" });
    assert.ok(!html.includes("<script>") && !html.includes("<b>this"));
    assert.match(html, /<form method="post" action="\/approve">/);
    assert.match(html, /value="a&quot;b"/);
    assert.equal(linkToken("token=abc.approved.1.x", "application/x-www-form-urlencoded"), "abc.approved.1.x");
    assert.equal(linkToken('{"token":"t"}', "application/json"), "t");
    assert.equal(linkToken("{nope", "application/json"), undefined);
  });
});

describe("resume under the registry timelock", () => {
  const REGISTRY = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
  const reverted = (errorName: string) => {
    const abi = registryAbi as Abi;
    const inner = new ContractFunctionRevertedError({ abi, data: encodeErrorResult({ abi, errorName }), functionName: "setPaused" });
    return new ContractFunctionExecutionError(inner, { abi, functionName: "setPaused", args: [], contractAddress: REGISTRY });
  };

  it("explains queue then execute in a short message instead of the raw revert", () => {
    const msg = resumeBlocked(reverted("NeedsTimelock"), REGISTRY);
    assert.ok(msg && msg.length <= 300, msg);
    assert.match(msg, /queue\(setPaused\(<agent account>, false\)\) on 0x5FbDB2315678afecb367f032d93F642f64180aa3.*execute.*resume here again.*new pause voids/);
  });

  it("leaves any other error alone", () => {
    assert.equal(resumeBlocked(reverted("NotOwner"), REGISTRY), undefined);
    assert.equal(resumeBlocked(new Error("rpc down"), REGISTRY), undefined);
  });
});
