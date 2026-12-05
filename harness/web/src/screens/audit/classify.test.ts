import assert from "node:assert/strict";
import test from "node:test";
import type { FeedEntry } from "../../api/types.ts";
import { heldResult, layerFromText, matchesLayer, outcomeOf, reasonOf, stopLabel, summaryParts, tally } from "./classify.ts";

let id = 0;
const e = (p: Partial<FeedEntry>): FeedEntry => ({ id: ++id, time: "2026-11-29T12:00:00.000Z", actor: "a", kind: "swap", status: "info", summary: "s", ...p });

test("layerFromText maps every layer string the harness writes", () => {
  const cases: [string, string | null][] = [
    ["harness gate 1 (schema)", "schema"],
    ["harness gate 2 (rate limit)", "rate"],
    ["harness gate 3 (policy)", "policy"],
    ["harness gate 4 (risk)", "risk"],
    ["harness gate 5 (build)", "simulate"],
    ["harness gate 6 (simulate)", "simulate"],
    ["on-chain hook", "hook"],
    ["registry", "hook"],
    ["router", "hook"],
    ["smart account", "hook"],
    ["on-chain health-factor check", "health"],
    ["hyperliquid (on-chain or venue)", "venue"],
    ["submit", "venue"],
    ["chain", "venue"],
    ["approval queue", null],
    ["something new", null],
  ];
  for (const [text, want] of cases) assert.equal(layerFromText(text), want, text);
});

test("outcomeOf: blocked by layer, held, executed, breach, and non-trade rows ignored", () => {
  assert.deepEqual(outcomeOf(e({ status: "rejected", layer: "harness gate 3 (policy)" })), { kind: "blocked", layer: "policy" });
  assert.deepEqual(outcomeOf(e({ status: "rejected", detail: { gates: [{ n: 1, name: "schema", pass: true, detail: "" }, { n: 2, name: "rate limit", pass: false, detail: "" }] } })), { kind: "blocked", layer: "rate" });
  assert.deepEqual(outcomeOf(e({ status: "rejected" })), { kind: "other" });
  assert.deepEqual(outcomeOf(e({ kind: "attack", status: "reverted", layer: "on-chain hook" })), { kind: "blocked", layer: "hook" });
  assert.deepEqual(outcomeOf(e({ kind: "attack", status: "reverted", layer: "mystery" })), { kind: "other" });
  assert.deepEqual(outcomeOf(e({ kind: "attack", status: "executed" })), { kind: "breach" });
  assert.deepEqual(outcomeOf(e({ kind: "perp", status: "executed" })), { kind: "executed" });
  assert.deepEqual(outcomeOf(e({ kind: "lend", status: "needs-approval", layer: "approval queue" })), { kind: "held" });
  assert.deepEqual(outcomeOf(e({ status: "dry-run" })), { kind: "dry-run" });
  assert.equal(outcomeOf(e({ kind: "agent", status: "rejected" })), null);
  assert.equal(outcomeOf(e({ kind: "admin", status: "info" })), null);
  assert.equal(outcomeOf(e({ kind: "lend", status: "info" })), null);
});

test("tally sums to the number of trade attempts", () => {
  const feed = [
    e({ status: "rejected", layer: "harness gate 1 (schema)" }),
    e({ status: "rejected", layer: "harness gate 4 (risk)" }),
    e({ kind: "attack", status: "reverted", layer: "on-chain health-factor check" }),
    e({ kind: "perp", status: "reverted", layer: "hyperliquid (on-chain or venue)" }),
    e({ status: "executed" }),
    e({ status: "needs-approval" }),
    e({ status: "rejected" }),
    e({ kind: "admin", status: "info" }),
  ];
  const t = tally(feed);
  assert.equal(t.attempts, 7);
  assert.deepEqual(t.blocked, { schema: 1, rate: 0, policy: 0, risk: 1, simulate: 0, hook: 0, health: 1, venue: 1 });
  assert.equal(t.executed + t.held + t.other + t.breach + t.dryRun + Object.values(t.blocked).reduce((a, b) => a + b, 0), t.attempts);
});

test("a smart-account stop is named as the smart account, also when reconcile decoded it", () => {
  const paused = e({ kind: "attack", status: "reverted", layer: "smart account", reason: "kill switch is on: the account blocks risk-increasing calls" });
  assert.deepEqual(outcomeOf(paused), { kind: "blocked", layer: "hook" });
  assert.equal(stopLabel(paused, "hook"), "Smart account");
  assert.equal(stopLabel(e({ layer: "on-chain hook" }), "hook"), "GuardHook");
  assert.equal(stopLabel(e({ layer: "harness gate 3 (policy)" }), "policy"), "Policy");

  const venue = "uniswap-v4 (on-chain or venue)";
  const decoded = e({ status: "reverted", layer: venue, reason: "reverted on-chain in smart account: kill switch is on" });
  assert.deepEqual(outcomeOf(decoded), { kind: "blocked", layer: "hook" });
  assert.equal(stopLabel(decoded, "hook"), "Smart account");
  assert.deepEqual(outcomeOf(e({ status: "reverted", layer: venue, reason: "reverted on-chain in on-chain health-factor check: HF 0.9" })), { kind: "blocked", layer: "health" });
  assert.deepEqual(outcomeOf(e({ status: "reverted", layer: venue, reason: "reverted on-chain (could not reproduce the reason)" })), { kind: "blocked", layer: "venue" });
  assert.deepEqual(outcomeOf(e({ kind: "perp", status: "reverted", layer: "hyperliquid (on-chain or venue)", reason: "paper venue rejected: reverted on-chain in smart account: x" })), { kind: "blocked", layer: "venue" });
});

test("the summary in words adds up to the attempts and leaves out empty outcomes, except the breach count", () => {
  const words = (feed: FeedEntry[]) => summaryParts(tally(feed)).map((p) => `${p.n} ${p.text}`).join(", ");
  const feed = [
    e({ status: "executed" }),
    e({ status: "executed" }),
    e({ status: "rejected", layer: "harness gate 4 (risk)" }),
    e({ kind: "attack", status: "reverted", layer: "on-chain hook" }),
    e({ status: "needs-approval" }),
    e({ kind: "admin", status: "info" }),
  ];
  assert.equal(words(feed), "2 executed, 2 blocked, 1 held for approval, 0 executed outside the mandate");
  assert.equal(summaryParts(tally(feed)).reduce((a, p) => a + p.n, 0), tally(feed).attempts);

  const rest = [e({ status: "dry-run" }), e({ status: "rejected" }), e({ status: "rejected" }), e({ kind: "attack", status: "executed" })];
  assert.equal(words(rest), "1 dry run, 2 other failures, 1 executed outside the mandate");
  assert.equal(summaryParts(tally(rest)).reduce((a, p) => a + p.n, 0), tally(rest).attempts);
  assert.equal(words([]), "0 executed outside the mandate");
});

test("a filter matches one layer or one outcome, and \"blocked\" matches every layer", () => {
  const rows = [
    outcomeOf(e({ status: "rejected", layer: "harness gate 4 (risk)" })),
    outcomeOf(e({ kind: "attack", status: "reverted", layer: "on-chain hook" })),
    outcomeOf(e({ status: "needs-approval" })),
    outcomeOf(e({ kind: "admin", status: "info" })),
  ];
  assert.deepEqual(rows.map((o) => matchesLayer(o, "blocked")), [true, true, false, false]);
  assert.deepEqual(rows.map((o) => matchesLayer(o, "risk")), [true, false, false, false]);
  assert.deepEqual(rows.map((o) => matchesLayer(o, "held")), [false, false, true, false]);
  assert.deepEqual(rows.map((o) => matchesLayer(o, "all")), [true, true, true, true]);
});

test("a held record's reason is the approval check's sentence: why first, the approval id after", () => {
  const gates = [
    { n: 4, name: "risk", pass: true, detail: "$4,500 notional within $5,000 cap" },
    { n: 4, name: "approval", pass: false, detail: "$4500 is above the auto-approve size; held for a human (approval e25464a12250)" },
  ];
  assert.equal(reasonOf(e({ status: "needs-approval", reason: "approval e25464a12250", detail: { gates } })), "$4500 is above the auto-approve size; held for a human (approval e25464a12250)");
  assert.equal(reasonOf(e({ status: "needs-approval", reason: "approval e25464a12250" })), "approval e25464a12250");
  // Any other record keeps its own reason, even with a failing check.
  assert.equal(reasonOf(e({ status: "rejected", reason: "trade is $20,000, per-trade cap is $5,000", detail: { gates } })), "trade is $20,000, per-trade cap is $5,000");
  assert.equal(reasonOf(e({ status: "executed" })), undefined);
});

test("a held record waits only while its approval is pending; after that it reads as the decision", () => {
  assert.deepEqual(heldResult("pending"), { text: "Needs approval", waiting: true });
  assert.deepEqual(heldResult("unknown"), { text: "Held for approval", waiting: false });
  assert.deepEqual((["approved", "used", "rejected", "expired"] as const).map((s) => heldResult(s)), [
    { text: "Approved", waiting: false },
    { text: "Approved and sent", waiting: false },
    { text: "Rejected", waiting: false },
    { text: "Approval expired", waiting: false },
  ]);
});
