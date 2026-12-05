import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../../api/client.ts";
import { getAdminToken, setAdminToken } from "../../api/token.ts";
import { startRun } from "./run.ts";

const req = { provider: "oss", model: "mock-70b" } as const;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Stands in for the server when it can trade: a run needs the bearer token "t". Records the header of every call. */
function server() {
  const seen: (string | null)[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    seen.push(auth);
    return auth === "Bearer t" ? reply(200, { runId: "r1" }) : reply(401, { error: "admin or agent token required: runs here can execute trades" });
  }) as typeof fetch;
  return { seen, restore: () => void (globalThis.fetch = real) };
}

test("a run sends the admin token on the first try when one is held", async () => {
  const s = server();
  setAdminToken("t");
  try {
    assert.deepEqual(await api.agentRun(req), { runId: "r1" });
    assert.deepEqual(s.seen, ["Bearer t"]);
  } finally {
    setAdminToken(null);
    s.restore();
  }
});

test("a 401 on starting a run asks for the admin token once and retries with it", async () => {
  const s = server();
  const reasons: (string | undefined)[] = [];
  const ask = async <T>(fn: () => Promise<T>, reason?: string) => {
    reasons.push(reason);
    setAdminToken("t");
    return fn();
  };
  try {
    assert.deepEqual(await startRun(req, ask), { runId: "r1" });
    assert.deepEqual(s.seen, [null, "Bearer t"]);
    assert.equal(reasons.length, 1);
    assert.deepEqual(await startRun(req, ask), { runId: "r1" }, "second run in the same tab");
    assert.deepEqual(s.seen, [null, "Bearer t", "Bearer t"]);
    assert.equal(reasons.length, 1, "no second prompt");
  } finally {
    setAdminToken(null);
    s.restore();
  }
});

test("cancelling the token prompt starts nothing, and other errors pass through", async () => {
  const s = server();
  try {
    assert.equal(await startRun(req, async () => null), null);
    assert.equal(getAdminToken(), null);
    globalThis.fetch = (async () => reply(429, { error: "an agent run is already in progress" })) as typeof fetch;
    await assert.rejects(startRun(req, async () => assert.fail("must not ask for a token on a 429")), /already in progress/);
  } finally {
    s.restore();
  }
});
