import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PipelineResult } from "../core/types.ts";
import { EXIT, printMode } from "./print.ts";
import type { ChatSession, SessionEvent } from "./session.ts";

const gates = (n: number, held = false) => [
  ...Array.from({ length: n }, (_, i) => ({ n: i + 1, name: `g${i + 1}`, pass: true, detail: "ok" })),
  ...(held ? [{ n: 4, name: "approval", pass: false, detail: "held for a human (approval a1)" }] : []),
];
const ACTION = { venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.2", orderType: "ioc" } as const;
const filled: PipelineResult = { status: "executed", gates: gates(8), action: ACTION, fill: { avgPx: 3000.1, filledSz: 0.2 } };
const held: PipelineResult = { status: "needs-approval", gates: gates(4, true), action: ACTION, approvalId: "a1", usdNotional: 600 };

/** Replays a script of events, as the real session would emit them. */
function fakeSession(events: SessionEvent[], final: string, heldIds: string[] = []): ChatSession {
  return {
    provider: "anthropic", model: "fake", id: "000000000000", history: [],
    async send(task, o = {}) {
      assert.equal(o.approve, undefined, "print mode has no human to ask");
      o.onEvent?.({ type: "start", task });
      for (const e of events) o.onEvent?.(e);
      o.onEvent?.({ type: "final", text: final });
      return { final, aborted: false, failed: final.startsWith("run failed:"), held: heldIds };
    },
    switchModel() {}, reset() {}, resume() {},
  };
}
function capture() {
  const buf = { out: "", err: "" };
  return { buf, io: { out: { write: (s: string) => (buf.out += s) }, err: { write: (s: string) => (buf.err += s) }, color: false } };
}

describe("mandate -p", () => {
  it("text: progress and gate strips on stderr, only the final answer on stdout", async () => {
    const { buf, io } = capture();
    const s = fakeSession([{ type: "text", text: "Buying." }, { type: "tool", name: "execute_action", input: {}, output: "{}", isError: false, result: filled }], "Bought 0.2 ETH.");
    assert.equal(await printMode(s, "buy eth", "text", io), EXIT.ok);
    assert.equal(buf.out, "Bought 0.2 ETH.\n");
    assert.match(buf.err, /execute_action\s+●●●●●●●●\s+filled\s+hyperliquid order buy 0\.2 ETH ioc/);
    assert.match(buf.err, /avgPx 3000\.1/);
  });

  it("json: one parseable event per line and nothing else on stdout", async () => {
    const { buf, io } = capture();
    const s = fakeSession([{ type: "tool", name: "get_mandate", input: {}, output: "{}", isError: false }], "done");
    assert.equal(await printMode(s, "check", "json", io), EXIT.ok);
    const lines = buf.out.trimEnd().split("\n").map((l) => JSON.parse(l) as { type: string });
    assert.deepEqual(lines.map((l) => l.type), ["start", "tool", "final"]);
    assert.equal(buf.err, "");
  });

  it("exits 3 when an action is left held for a human, and says nothing was sent", async () => {
    const { buf, io } = capture();
    const s = fakeSession([{ type: "held", approvalId: "a1", result: held }, { type: "tool", name: "execute_action", input: {}, output: "{}", isError: false, result: held }], "It needs your approval.", ["a1"]);
    assert.equal(await printMode(s, "buy more", "text", io), EXIT.held);
    assert.match(buf.err, /●●●◐○○○○\s+held/);
    assert.match(buf.err, /nothing was sent/);
  });

  it("exits 1 on a failed run or a session error; json mode reports the error as an event", async () => {
    assert.equal(await printMode(fakeSession([], "run failed: model unreachable"), "x", "text", capture().io), EXIT.failed);
    const { buf, io } = capture();
    const broken: ChatSession = { ...fakeSession([], ""), send: async () => Promise.reject(new Error("no venues are installed")) };
    assert.equal(await printMode(broken, "x", "json", io), EXIT.failed);
    assert.deepEqual(JSON.parse(buf.out), { type: "error", message: "no venues are installed" });
  });

  it("strips terminal escapes from model text before printing it", async () => {
    const { buf, io } = capture();
    await printMode(fakeSession([{ type: "text", text: "hi\x1b[2J\x1b]0;pwned\x07" }], "ok\x1b[31m red"), "x", "text", io);
    assert.ok(!buf.err.includes("\x1b") && !buf.out.includes("\x1b"));
    assert.equal(buf.out, "ok red\n");
  });
});
