import "./resolve.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SessionFactory, ToolCall, Turn } from "../agent/providers.ts";
import { AuthSchema, ConfigSchema, ensureHome, paths } from "../host/home.ts";
import { createHost } from "../host/host.ts";
import { mandateTemplate } from "./init.ts";
import { ABORTED, createChatSession, decideAndRun, type SessionEvent } from "./session.ts";
import { scaffoldVenue } from "./venues.ts";

const LEND = { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 20_000, max_trade_usd: 10_000 };
const supply = (amount: string) => ({ venue: "my-lend", type: "supply", asset: "WETH", amount, enabled: null, rationale: null });

/** A home with one extension venue (the lending template's in-memory market) and a mandate that holds above $250. */
async function setup() {
  const p = paths(join(mkdtempSync(join(tmpdir(), "mandate-session-")), "home"));
  ensureHome(p);
  scaffoldVenue({ id: "my-lend", kind: "lending", dest: join(p.extensions, "my-lend") });
  const m = mandateTemplate(Date.now());
  writeFileSync(p.mandate, JSON.stringify({ ...m, portfolio: { ...m.portfolio, max_gross_exposure_usd: 1e6, max_daily_turnover_usd: 1e6 }, venues: { "my-lend": LEND } }));
  const host = await createHost({ paths: p, config: ConfigSchema.parse({ enabled: ["my-lend"] }), auth: AuthSchema.parse({}), env: {} });
  // Same URL as the loader used, so this is the very module instance the venue runs from.
  const { market } = (await import(pathToFileURL(join(p.extensions, "my-lend", "index.ts")).href)) as { market: { state: { sent: unknown[] } } };
  return { host, market };
}

let n = 0;
const call = (name: string, input: unknown): ToolCall => ({ id: `c${n++}`, name, input });
function scripted(turns: Turn[]): SessionFactory {
  return () => {
    let i = 0;
    return { turn: async (_r, o) => (o.signal?.throwIfAborted(), turns[i++] ?? { text: "done", calls: [] }) };
  };
}
const buyScript = (amount: string) => scripted([
  { text: "Previewing.", calls: [call("preview_action", { action: supply(amount) })] },
  { text: "", calls: [call("execute_action", { action: supply(amount) })] },
  { text: "Finished.", calls: [] },
]);

describe("chat session: inline approval", () => {
  it("a yes at the keyboard approves exactly the held action, which then passes every gate again", async () => {
    const { host, market } = await setup();
    const events: SessionEvent[] = [];
    const s = createChatSession(host, { provider: "anthropic", model: "fake", factory: buyScript("1") });
    let asked = 0;
    const r = await s.send("supply 1 WETH", { onEvent: (e) => events.push(e), approve: async ({ result }) => (asked++, assert.equal(result.status, "needs-approval"), true) });
    assert.equal(asked, 1);
    assert.deepEqual(r, { final: "Finished.", aborted: false, failed: false, held: [] });
    const exec = events.find((e) => e.type === "tool" && e.name === "execute_action");
    assert.equal(exec?.type === "tool" && exec.result?.status, "executed");
    assert.ok(exec?.type === "tool" && exec.result?.gates.some((g) => g.name === "approval" && g.pass));
    assert.deepEqual(events.map((e) => e.type), ["start", "text", "tool", "held", "decided", "tool", "final"]);
    assert.equal(market.state.sent.length, 1);
    assert.equal(host.approvals.list()[0].status, "used");
    assert.equal(s.history.length, 2, "the turn is kept for the next message");
  });

  it("a no sends nothing and records the rejection", async () => {
    const { host, market } = await setup();
    const events: SessionEvent[] = [];
    const s = createChatSession(host, { provider: "anthropic", model: "fake", factory: buyScript("1") });
    await s.send("supply 1 WETH", { onEvent: (e) => events.push(e), approve: async () => false });
    const exec = events.find((e) => e.type === "tool" && e.name === "execute_action");
    assert.equal(exec?.type === "tool" && exec.result?.status, "rejected");
    assert.equal(market.state.sent.length, 0);
    assert.equal(host.approvals.list()[0].status, "rejected");
  });

  it("without a human (print mode) the action stays held and nothing is sent; /approvals can approve it later", async () => {
    const { host, market } = await setup();
    const s = createChatSession(host, { provider: "anthropic", model: "fake", factory: buyScript("1") });
    const r = await s.send("supply 1 WETH");
    assert.equal(r.held.length, 1);
    const a = host.approvals.list()[0];
    assert.equal(a.status, "pending");
    assert.equal(market.state.sent.length, 0);

    const ctx = { ...host.context, actor: "operator" };
    const later = await decideAndRun(host, a.id, true, (a.action as { action: unknown }).action, ctx);
    assert.equal(later?.status, "executed");
    assert.equal(market.state.sent.length, 1);
    assert.equal(await decideAndRun(host, a.id, true, (a.action as { action: unknown }).action, ctx), undefined, "an approval is spent once");
    assert.equal(market.state.sent.length, 1);
  });

  it("below the auto-approve size nothing is asked", async () => {
    const { host, market } = await setup();
    const s = createChatSession(host, { provider: "anthropic", model: "fake", factory: buyScript("0.01") });
    const r = await s.send("supply a little", { approve: async () => assert.fail("must not ask") });
    assert.deepEqual(r.held, []);
    assert.equal(market.state.sent.length, 1);
  });

  it("aborting while the question is open answers no and stops the turn", async () => {
    const { host, market } = await setup();
    const ac = new AbortController();
    const s = createChatSession(host, { provider: "anthropic", model: "fake", factory: buyScript("1") });
    const r = await s.send("supply 1 WETH", {
      signal: ac.signal,
      approve: () => new Promise((res) => {
        ac.signal.addEventListener("abort", () => res(false));
        ac.abort();
      }),
    });
    assert.equal(r.final, ABORTED);
    assert.equal(r.aborted, true);
    assert.equal(market.state.sent.length, 0);
  });
});
