import assert from "node:assert/strict";
import test from "node:test";
import { budgetLeft, triggerState, triggerValue } from "./watch.ts";

test("a trigger error outranks firing and cooldown", () => {
  assert.equal(triggerState({ error: "no portfolio", firing: true, cooldownUntil: 99 }, 10), "error");
  assert.equal(triggerState({ error: null, firing: true, cooldownUntil: 99 }, 10), "firing");
  assert.equal(triggerState({ error: null, firing: false, cooldownUntil: 99 }, 10), "cooling");
  assert.equal(triggerState({ error: null, firing: false, cooldownUntil: 5 }, 10), "ok");
  assert.equal(triggerState({ error: null, firing: false, cooldownUntil: null }, 10), "ok");
});

test("trigger values use the watcher's units per kind", () => {
  assert.equal(triggerValue("health", 1.4234), "1.42");
  assert.equal(triggerValue("funding", 0.0005), "0.0500%/h");
  assert.equal(triggerValue("drift", 0.125), "12.5%");
  assert.equal(triggerValue("drawdown", 3.21), "3.2%");
  assert.equal(triggerValue("liquidation", 8), "8.0%");
  assert.equal(triggerValue("health", null), "—");
});

test("budget left never goes negative", () => {
  assert.equal(budgetLeft({ used: 2, limit: 5 }), 3);
  assert.equal(budgetLeft({ used: 7, limit: 5 }), 0);
});
