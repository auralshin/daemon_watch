import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalIdOf, heldStatus } from "./approvals.ts";

const NOW = 1_000_000;
const appr = (id: string, status: "pending" | "approved" | "rejected" | "used", o: { expiresAt?: number; decidedBy?: string } = {}) => ({ id, status, expiresAt: o.expiresAt ?? NOW + 60_000, decidedBy: o.decidedBy });
// Shapes copied from GET /api/feed.
const held = (id: string) => ({
  layer: "approval queue",
  reason: `approval ${id}`,
  detail: { gates: [{ n: 4, name: "risk", pass: true, detail: "$4,500 notional within $5,000 cap" }, { n: 4, name: "approval", pass: false, detail: `$4500 is above the auto-approve size; held for a human (approval ${id})` }] },
});

test("the approval id comes from approvalId, then the reason, then the approval check", () => {
  assert.equal(approvalIdOf(held("e25464a12250")), "e25464a12250");
  assert.equal(approvalIdOf({ approvalId: "040e9afe1571", reason: "needs human approval" }), "040e9afe1571");
  assert.equal(approvalIdOf({ reason: "needs human approval", detail: held("040e9afe1571").detail }), "040e9afe1571");
  assert.equal(approvalIdOf({ reason: "needs human approval" }), null);
  assert.equal(approvalIdOf({ reason: "approval queue is full", detail: "not an object" }), null);
});

test("a held record follows its approval", () => {
  const list = [appr("aaaaaaaaaaa1", "pending"), appr("aaaaaaaaaaa2", "approved"), appr("aaaaaaaaaaa3", "rejected", { decidedBy: "operator" }), appr("aaaaaaaaaaa4", "used", { expiresAt: NOW - 1 })];
  assert.equal(heldStatus(held("aaaaaaaaaaa1"), list, NOW), "pending");
  assert.equal(heldStatus(held("aaaaaaaaaaa2"), list, NOW), "approved");
  assert.equal(heldStatus(held("aaaaaaaaaaa3"), list, NOW), "rejected");
  assert.equal(heldStatus(held("aaaaaaaaaaa4"), list, NOW), "used");
});

test("an approval nobody can act on any more is expired", () => {
  // The server lists a timed-out pending approval as rejected by "timeout".
  assert.equal(heldStatus(held("aaaaaaaaaaa1"), [appr("aaaaaaaaaaa1", "rejected", { decidedBy: "timeout", expiresAt: NOW - 1 })], NOW), "expired");
  assert.equal(heldStatus(held("aaaaaaaaaaa1"), [appr("aaaaaaaaaaa1", "pending", { expiresAt: NOW })], NOW), "expired");
  // Approved but never resubmitted in time: the server refuses to spend it.
  assert.equal(heldStatus(held("aaaaaaaaaaa1"), [appr("aaaaaaaaaaa1", "approved", { expiresAt: NOW - 1 })], NOW), "expired");
});

test("no list, no id or no such approval is unknown", () => {
  assert.equal(heldStatus(held("aaaaaaaaaaa1"), null, NOW), "unknown");
  assert.equal(heldStatus(held("aaaaaaaaaaa1"), [appr("bbbbbbbbbbb1", "pending")], NOW), "unknown");
  assert.equal(heldStatus({ reason: "needs human approval" }, [appr("aaaaaaaaaaa1", "pending")], NOW), "unknown");
});
