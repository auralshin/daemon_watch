import assert from "node:assert/strict";
import test from "node:test";
import { isSessionId, parseAnalytics, parseChannels, parseNotified, parseSession, parseSessions, parseSigCheck, parseWatch, venueNetwork } from "./parse.ts";

test("session ids are the store's 12 hex characters, so nothing else reaches a URL", () => {
  assert.equal(isSessionId("0123456789ab"), true);
  for (const id of ["../../auth", "0123456789AB", "0123456789a", "0123456789abc", "", 12, null]) assert.equal(isSessionId(id), false);
});

test("the sessions list keeps well-formed rows and drops the rest", () => {
  const rows = parseSessions([
    { id: "0123456789ab", createdAt: 1, updatedAt: 5, provider: "anthropic", model: "claude-opus-5-5", messages: 4, title: "rebalance" },
    { id: "../etc/passwd", createdAt: 1, updatedAt: 2, messages: 1, title: "x" },
    { id: "aaaaaaaaaaaa", createdAt: "1", updatedAt: 2 },
    { id: "bbbbbbbbbbbb", createdAt: 1, updatedAt: 2, model: 7 },
    "junk",
  ]);
  assert.deepEqual(rows, [
    { id: "0123456789ab", createdAt: 1, updatedAt: 5, provider: "anthropic", model: "claude-opus-5-5", messages: 4, title: "rebalance" },
    { id: "bbbbbbbbbbbb", createdAt: 1, updatedAt: 2, provider: undefined, model: undefined, messages: 0, title: "" },
  ]);
  assert.throws(() => parseSessions({ sessions: [] }), /unexpected response from \/api\/sessions/);
});

test("a saved session keeps only user and assistant prose turns", () => {
  const s = parseSession({ id: "0123456789ab", createdAt: 1, updatedAt: 9, turns: [{ role: "user", text: "hi" }, { role: "tool", text: "secret output" }, { role: "assistant", text: 3 }, { role: "assistant", text: "done" }] });
  assert.deepEqual(s.turns, [{ role: "user", text: "hi" }, { role: "assistant", text: "done" }]);
  assert.equal(s.updatedAt, 9);
  assert.throws(() => parseSession({ id: "0123456789ab", createdAt: 1 }), /unexpected response/);
});

const watch = {
  running: true,
  busy: false,
  intervalMs: 60_000,
  lastTickAt: 1000,
  lastError: null,
  budget: { day: "2026-11-29", llmRuns: { used: 1, limit: 5 }, actions: { used: 0, limit: 3 }, error: null },
  triggers: [
    { id: "hf", kind: "health", value: 1.4, firing: true, lastFiredAt: 900, cooldownUntil: 2_700, error: null },
    { id: "fund", kind: "funding", value: null, firing: false, lastFiredAt: null, cooldownUntil: null, error: "funding read failed" },
    { kind: "price" },
  ],
  lastRun: { at: 900, triggers: ["hf", 4], ok: true, error: null },
};

test("watch status parses the watcher's own status() shape", () => {
  const w = parseWatch(watch);
  assert.ok(w);
  assert.equal(w.triggers.length, 2);
  assert.equal(w.triggers[1].error, "funding read failed");
  assert.deepEqual(w.lastRun, { at: 900, triggers: ["hf"], ok: true, error: null });
  assert.deepEqual(w.budget.llmRuns, { used: 1, limit: 5 });
  assert.throws(() => parseWatch({ ...watch, budget: { day: "x" } }), /\/api\/watch/);
  assert.throws(() => parseWatch({ status: watch }), /\/api\/watch/);
});

test("watch mode that is not configured parses to null, not an error", () => {
  assert.equal(parseWatch({ configured: false }), null);
  assert.throws(() => parseWatch({ configured: true }), /\/api\/watch/);
});

test("analytics drops malformed rows and zero counts; a wrong shape throws", () => {
  const a = parseAnalytics({
    rejections: [{ venue: "hyperliquid", gate: 4, name: "risk", count: 3 }, { venue: "x", gate: "4", count: 1 }, { venue: "y", gate: 3, name: "policy", count: 0 }],
    fills: [{ venue: "uniswap-v4", at: 5, summary: "swap", simulated: 100, reconciled: 99.5, driftBps: -50 }, { venue: "uniswap-v4", at: 6, simulated: 1, reconciled: 1, driftBps: Number.NaN }],
  });
  assert.deepEqual(a.rejections, [{ venue: "hyperliquid", gate: 4, name: "risk", count: 3 }]);
  assert.equal(a.fills.length, 1);
  assert.throws(() => parseAnalytics({ rejections: [] }), /\/api\/analytics/);
});

test("notification results and channels keep known channels only", () => {
  assert.equal(parseNotified(undefined), undefined);
  assert.deepEqual(parseNotified([{ channel: "telegram", ok: true, status: 200 }, { channel: "email", ok: true }, { channel: "slack", ok: false, error: "500" }]), [
    { channel: "telegram", ok: true, status: 200, error: undefined },
    { channel: "slack", ok: false, status: undefined, error: "500" },
  ]);
  assert.deepEqual(parseChannels({ channels: ["slack", "pager"] }), ["slack"]);
  assert.equal(parseChannels(undefined), undefined);
});

test("a signature check needs real addresses when ok, and a reason when not", () => {
  const a = "0x1111111111111111111111111111111111111111";
  assert.deepEqual(parseSigCheck({ ok: true, signer: a, chainId: 31337, account: a, registry: a }), { ok: true, signer: a, chainId: 31337, account: a, registry: a });
  assert.equal(parseSigCheck({ ok: true, signer: "0xnope", chainId: 1, account: a, registry: a }), undefined);
  assert.equal(parseSigCheck({ ok: true, signer: a, chainId: 31337, account: a }), undefined);
  assert.equal(parseSigCheck({ ok: true, signer: a, chainId: 31337, account: a, registry: "0xnope" }), undefined);
  assert.deepEqual(parseSigCheck({ ok: false, reason: "no mandate.sig.json" }), { ok: false, reason: "no mandate.sig.json" });
  assert.equal(parseSigCheck({ ok: false }), undefined);
  assert.equal(parseSigCheck(undefined), undefined);
});

test("the venue network is read from env or the top level, and nothing else", () => {
  assert.equal(venueNetwork({ env: { hyperliquidNetwork: "testnet" } }), "testnet");
  assert.equal(venueNetwork({ env: {}, hyperliquidNetwork: "mainnet" }), "mainnet");
  assert.equal(venueNetwork({ env: { hyperliquidNetwork: "devnet" } }), undefined);
});
