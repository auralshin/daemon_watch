import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { feedSince, lastFeedId, onFeed, record } from "./feed.ts";

describe("feed", () => {
  it("strips hidden characters from every text field before anyone sees them", () => {
    const seen: string[] = [];
    const off = onFeed((e) => seen.push(e.summary));
    const e = record({ actor: "agent​ x", kind: "swap", status: "rejected", summary: "swap 1 USDC\u{E0041}\u{E0042}\nnext line", reason: "why‮hidden", detail: { gates: [{ detail: "a⁠b" }] } });
    off();
    assert.equal(e.actor, "agent x");
    assert.equal(e.summary, "swap 1 USDC next line");
    assert.equal(e.reason, "whyhidden");
    assert.deepEqual(e.detail, { gates: [{ detail: "ab" }] });
    assert.deepEqual(seen, [e.summary]);
  });

  it("redacts env secrets that an error message echoes", () => {
    process.env.TEST_API_KEY = "sk-test-0123456789abcdef";
    const e = record({ actor: "t", kind: "admin", status: "error", summary: "boom", reason: "request to https://rpc/sk-test-0123456789abcdef failed", detail: { msg: "key sk-test-0123456789abcdef" } });
    delete process.env.TEST_API_KEY;
    assert.ok(!JSON.stringify(e).includes("sk-test-0123456789abcdef"));
  });

  it("resumes after an id and reports the newest id", () => {
    const a = record({ actor: "t", kind: "admin", status: "info", summary: "a" });
    const b = record({ actor: "t", kind: "admin", status: "info", summary: "b" });
    assert.deepEqual(feedSince(a.id).map((e) => e.summary), ["b"]);
    assert.equal(lastFeedId(), b.id);
  });
});
