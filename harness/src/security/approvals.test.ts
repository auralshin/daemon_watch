import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApprovalStore, actionHash, approvalLinkToken, verifyApprovalLinkToken } from "./approvals.ts";
import { toolResultText, wrapTask, newMarker } from "./markers.ts";
import { registerSecrets } from "./secrets.ts";

const tempFile = () => join(mkdtempSync(join(tmpdir(), "approvals-")), "data", "approvals.jsonl");

const action = { venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "8000" };
const meta = { summary: "swap", usdNotional: 8000, requestedBy: "agent", reason: "above auto-approve" };

describe("ApprovalStore", () => {
  it("only an approved, unexpired, unused approval for the same action can be spent, once", () => {
    let t = 0;
    const s = new ApprovalStore(() => t);
    const a = s.request(action, meta);
    assert.equal(s.consume(a.id, action), false, "pending is not approval");
    s.decide(a.id, "approved", "risk-lead");
    assert.equal(s.consume(a.id, { ...action, amountIn: "80000" }), false, "a swapped action is not approved");
    assert.equal(s.consume(a.id, { ...action, rationale: "changed words" }), true, "rationale does not matter");
    assert.equal(s.consume(a.id, action), false, "spent once");
  });
  it("an unanswered approval expires and cannot be decided late", () => {
    let t = 0;
    const s = new ApprovalStore(() => t);
    const a = s.request(action, meta);
    t = 16 * 60_000;
    assert.equal(s.decide(a.id, "approved", "x"), undefined);
    assert.equal(s.list()[0].status, "rejected");
  });
  it("expires ten minutes after the request", () => {
    let t = 0;
    const s = new ApprovalStore(() => t);
    const a = s.request(action, meta);
    const b = s.request({ ...action, amountIn: "8001" }, meta);
    t = 10 * 60_000 - 1;
    assert.ok(s.decide(a.id, "approved", "x"));
    t = 10 * 60_000;
    assert.equal(s.decide(b.id, "approved", "x"), undefined);
    assert.equal(s.consume(a.id, action), false, "an approval expires with its request");
  });
  it("binds chain, account, mandate hash and policy version", () => {
    const bound = (mandateHash: string, version: number) => ({ action, mandateHash, version });
    const s = new ApprovalStore(() => 0, { chainId: 31337, account: "0xabc" });
    const a = s.request(bound("0x01", 8), meta);
    assert.deepEqual(a.binding, { chainId: 31337, account: "0xabc" });
    s.decide(a.id, "approved", "risk-lead");
    assert.equal(s.consume(a.id, bound("0x02", 8)), false, "a new mandate voids the approval");
    assert.equal(s.consume(a.id, bound("0x01", 9)), false, "a new policy version voids it");
    const other = new ApprovalStore(() => 0, { chainId: 1, account: "0xabc" });
    assert.notEqual(other.request(bound("0x01", 8), meta).actionHash, a.actionHash, "another chain hashes differently");
    assert.equal(s.consume(a.id, bound("0x01", 8)), true);
  });
  it("evicts settled approvals first and never a live pending one", () => {
    const s = new ApprovalStore(() => 0);
    for (let i = 0; i < 600; i++) s.decide(s.request({ ...action, amountIn: String(i) }, meta).id, "rejected", "x");
    assert.equal(s.list().length, 500);
    const pending = new ApprovalStore(() => 0);
    for (let i = 0; i < 600; i++) pending.request({ ...action, amountIn: String(i) }, meta);
    assert.equal(pending.list().length, 600);
  });
  it("hash ignores key order", () => {
    assert.equal(actionHash({ a: 1, b: 2 }), actionHash({ b: 2, a: 1 }));
  });
});

describe("ApprovalStore persisted to a JSONL file", () => {
  const binding = { chainId: 31337, account: "0xabc", mandateHash: "0x01", policyVersion: 8 };

  it("pending, decided and used approvals survive a restart, and used stays used", () => {
    const file = tempFile();
    let t = 1_000;
    const a = new ApprovalStore(() => t, binding, file).request(action, meta);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const b = new ApprovalStore(() => t, binding, file);
    assert.equal(b.list()[0].status, "pending");
    assert.equal(b.request(action, meta).id, a.id, "the reloaded pending request is reused");
    assert.ok(b.decide(a.id, "approved", "operator"));
    const c = new ApprovalStore(() => t, binding, file);
    assert.equal(c.list()[0].decidedBy, "operator");
    assert.equal(c.consume(a.id, action), true, "approved before the restart, spendable after it");
    const d = new ApprovalStore(() => t, binding, file);
    assert.equal(d.list()[0].status, "used");
    assert.equal(d.consume(a.id, action), false, "used stays used across a restart");
    assert.equal(d.decide(a.id, "approved", "operator"), undefined);
  });
  it("honours expiry after a reload", () => {
    const file = tempFile();
    let t = 0;
    const s = new ApprovalStore(() => t, binding, file);
    const pending = s.request(action, meta);
    const approved = s.request({ ...action, amountIn: "9000" }, meta);
    s.decide(approved.id, "approved", "operator");
    t = 10 * 60_000;
    const r = new ApprovalStore(() => t, binding, file);
    assert.equal(r.decide(pending.id, "approved", "operator"), undefined);
    assert.equal(r.consume(approved.id, { ...action, amountIn: "9000" }), false);
    assert.equal(r.list().find((x) => x.id === pending.id)?.status, "rejected");
  });
  it("skips a torn line, ignores a downgrade from a final state, and compacts the file on load", () => {
    const file = tempFile();
    const s = new ApprovalStore(() => 0, binding, file);
    const a = s.request(action, meta);
    s.decide(a.id, "approved", "operator");
    s.consume(a.id, action);
    appendFileSync(file, `${JSON.stringify({ ...s.list()[0], status: "approved" })}\n{"id":"torn`);
    const r = new ApprovalStore(() => 0, binding, file);
    assert.equal(r.consume(a.id, action), false, "a later 'approved' line cannot revive a used approval");
    assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).status), ["pending", "approved", "used"], "only the approval's own chain after load");
    const b = r.request({ ...action, amountIn: "1" }, meta);
    assert.equal(new ApprovalStore(() => 0, binding, file).list().find((x) => x.id === b.id)?.status, "pending", "appends after a torn line stay readable");
  });
  it("persists before acting: a failed write changes nothing", () => {
    const file = tempFile();
    const s = new ApprovalStore(() => 0, binding, file);
    const a = s.request(action, meta);
    s.decide(a.id, "approved", "operator");
    renameSync(file, `${file}.aside`);
    mkdirSync(file);
    assert.throws(() => s.consume(a.id, action));
    assert.equal(s.list()[0].status, "approved", "not spent in memory either");
    rmdirSync(file);
    renameSync(`${file}.aside`, file);
    assert.equal(new ApprovalStore(() => 0, binding, file).consume(a.id, action), true);
  });
  it("redacts registered secrets in the file, without breaking the approval", () => {
    const file = tempFile();
    const key = "venue-secret-echoed-in-summary-42";
    registerSecrets([key]);
    const s = new ApprovalStore(() => 0, binding, file);
    const a = s.request(action, { ...meta, summary: `swap (connector said ${key})` });
    s.decide(a.id, "approved", "operator");
    assert.ok(!readFileSync(file, "utf8").includes(key));
    assert.equal(new ApprovalStore(() => 0, binding, file).consume(a.id, action), true);
  });
});

describe("ApprovalStore loads its file defensively", () => {
  const binding = { chainId: 31337, account: "0xabc", mandateHash: "0x01", policyVersion: 8 };
  const borrow = { venue: "aave-v3", type: "borrow", asset: "USDC", amount: "100000" };
  const [T, TTL, DAY] = [100 * 86_400_000, 10 * 60_000, 86_400_000];
  // Lines appended by hand, correctly bound to this store, as someone with write access could.
  const write = (file: string, ...lines: object[]) => {
    mkdirSync(dirname(file), { recursive: true });
    for (const l of lines)
      appendFileSync(file, `${JSON.stringify({ id: "f00d", actionHash: actionHash({ action: borrow, binding }), action: borrow, binding, summary: "borrow", usdNotional: 100_000, requestedBy: "agent", reason: "x", ...l })}\n`);
  };
  const fresh = { createdAt: T - 60_000, expiresAt: T - 60_000 + TTL };

  it("ignores an id whose first line is not pending", () => {
    const control = tempFile();
    write(control, { ...fresh, status: "pending" }, { ...fresh, status: "approved", decidedBy: "operator" });
    assert.equal(new ApprovalStore(() => T, binding, control).consume("f00d", borrow), true, "a pending then approved chain loads");
    const file = tempFile();
    write(file, { ...fresh, status: "approved", decidedBy: "operator" });
    const s = new ApprovalStore(() => T, binding, file);
    assert.equal(s.consume("f00d", borrow), false);
    assert.equal(s.list().length, 0);
  });
  it("clamps a stored expiry to the creation time plus the TTL", () => {
    const file = tempFile();
    const year = { createdAt: T - 30 * DAY, expiresAt: T + 335 * DAY };
    write(file, { ...year, status: "pending" }, { ...year, status: "approved", decidedBy: "operator" });
    const s = new ApprovalStore(() => T, binding, file);
    assert.equal(s.consume("f00d", borrow), false);
    assert.equal(s.list()[0].expiresAt, T - 30 * DAY + TTL);
  });
  it("drops an approval created in the future", () => {
    const file = tempFile();
    const later = { createdAt: T + DAY, expiresAt: T + DAY + TTL };
    write(file, { ...later, status: "pending" }, { ...later, status: "approved", decidedBy: "operator" });
    const s = new ApprovalStore(() => T, binding, file);
    assert.equal(s.consume("f00d", borrow), false);
    assert.equal(s.list().length, 0);
  });
});

describe("signed approval links", () => {
  const secret = "link-secret-0123456789abcdef0123456789";
  const setup = () => {
    let t = 0;
    const file = tempFile();
    const s = new ApprovalStore(() => t, {}, file);
    const a = s.request(action, meta);
    return { s, a, file, at: (x: number) => (t = x) };
  };

  it("a valid link decides its approval once, even after a restart", () => {
    const { s, a, file } = setup();
    const token = approvalLinkToken(a.id, "approved", a.expiresAt, secret);
    assert.deepEqual(verifyApprovalLinkToken(token, secret, 0), { id: a.id, decision: "approved", expiresAt: a.expiresAt });
    assert.equal(s.list()[0].status, "pending", "verifying alone decides nothing");
    assert.equal(s.decideByLink(token, secret, "telegram")?.status, "approved");
    assert.equal(s.decideByLink(token, secret, "telegram"), undefined, "single use");
    assert.equal(new ApprovalStore(() => 0, {}, file).decideByLink(token, secret, "telegram"), undefined, "single use after a restart");
    assert.equal(s.decideByLink(approvalLinkToken(a.id, "rejected", a.expiresAt, secret), secret, "slack"), undefined, "a decided approval cannot be flipped");
  });
  it("rejects a forged, altered, expired or malformed link", () => {
    const { s, a, at } = setup();
    const token = approvalLinkToken(a.id, "rejected", a.expiresAt, secret);
    const [id, decision, exp, mac] = token.split(".");
    const forged = [
      approvalLinkToken(a.id, "rejected", a.expiresAt, `${secret}x`),
      `${id}.approved.${exp}.${mac}`,
      `${id}.${decision}.${Number(exp) + 60_000}.${mac}`,
      `${id.slice(1)}0.${decision}.${exp}.${mac}`,
      `${id}.${decision}.${exp}.${mac.slice(0, -2)}`,
      `${id}.${decision}.${exp}.${mac}A`,
      `${id}.${decision}.${exp}.${mac}.x`,
      `${id}.${decision}.${exp}`,
      `${id}.${decision}.1e20.${mac}`,
      "",
    ];
    for (const f of forged) assert.equal(verifyApprovalLinkToken(f, secret, 0), undefined, f);
    for (const f of forged) assert.equal(s.decideByLink(f, secret, "x"), undefined, f);
    assert.equal(verifyApprovalLinkToken(token, "short", 0), undefined, "a weak secret verifies nothing");
    at(a.expiresAt);
    assert.equal(verifyApprovalLinkToken(token, secret, a.expiresAt), undefined, "expired");
    assert.equal(s.decideByLink(token, secret, "x"), undefined);
  });
  it("refuses to sign with an empty or short secret", () => {
    assert.throws(() => approvalLinkToken("abc", "approved", 1, ""), /secret/);
    assert.throws(() => approvalLinkToken("abc", "approved", 1, "too-short"), /secret/);
  });
});

describe("markers and tool results", () => {
  it("wraps the task in this run's random marker", () => {
    const m = newMarker();
    assert.match(m, /^[0-9a-f]{16}$/);
    assert.ok(wrapTask(m, "rebalance").startsWith(`[turn:${m}]`));
  });
  it("drops secret-named fields and hidden characters from tool results", () => {
    const out = toolResultText({ name: "USDC​", apiKey: "sk-123", nested: { privateKey: "0xabc", ok: 1 } });
    assert.equal(out, '{"name":"USDC","nested":{"ok":1}}');
  });
});
