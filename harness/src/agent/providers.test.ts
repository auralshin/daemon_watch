import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { anthropicUserBlocks, looksLikeToolCall, openSession, type ModelSession, type ProviderId } from "./providers.ts";
import { familySettings } from "./prompts.ts";
import { toolNames } from "./tools.ts";

/** Points every provider at a local server for the length of fn, then restores the env. */
async function withEndpoint(handler: RequestListener, fn: (open: (p: ProviderId) => ModelSession) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const vars = { ANTHROPIC_API_KEY: "test", ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: url, OPENAI_API_KEY: "test", OPENAI_BASE_URL: `${url}/v1`, OSS_API_KEY: "test", OSS_BASE_URL: `${url}/v1` };
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (v: Record<string, string | undefined>) => {
    for (const [k, x] of Object.entries(v)) if (x === undefined) delete process.env[k]; else process.env[k] = x;
  };
  set(vars);
  try {
    await fn((p) => {
      const model = p === "anthropic" ? "claude-haiku-5-5" : "test-model";
      return openSession(p, { model, family: "oss-small", settings: familySettings("oss-small", model), system: "s", firstUser: "u", tools: [] });
    });
  } finally {
    set(saved);
    server.closeAllConnections();
    server.close();
  }
}

describe("model call limits", () => {
  for (const provider of ["anthropic", "openai", "oss"] satisfies ProviderId[]) {
    it(`${provider}: an endpoint that never answers is aborted by the run signal, not retried`, { timeout: 3_000 }, async () => {
      let hits = 0;
      await withEndpoint(() => void hits++, async (open) => {
        await assert.rejects(open(provider).turn([], { toolChoice: "auto", signal: AbortSignal.timeout(200) }), (e: Error) => /abort/i.test(`${e.name} ${e.message}`));
      });
      assert.equal(hits, 1);
    });

    it(`${provider}: a failing call is retried once, not twice`, { timeout: 5_000 }, async () => {
      let hits = 0;
      const fail: RequestListener = (_req, res) => (hits++, res.writeHead(500, { "content-type": "application/json", "retry-after-ms": "1" }).end("{}"));
      await withEndpoint(fail, async (open) => {
        await assert.rejects(open(provider).turn([], { toolChoice: "auto" }));
      });
      assert.equal(hits, 2);
    });
  }
});

describe("looksLikeToolCall", () => {
  const leaked = [
    '[TOOL_CALLS][{"name": "get_mandate", "arguments": {}}]',
    '{"name": "preview_action", "arguments": {"action": {"venue": "aave-v3"}}}',
    'get_market(market="ETH")',
    "get_mandate()",
    'execute_action({"action": {}})',
    "<|start|>assistant<|channel|>commentary to=functions.get_mandate <|constrain|>json<|message|>{}<|call|>",
    '<tool_call>\n{"name": "get_portfolio", "arguments": {}}\n</tool_call>',
    '<function=read_research>{"topic": "ETH"}</function>',
  ];
  for (const text of leaked) it(`flags ${JSON.stringify(text.slice(0, 40))}`, () => assert.equal(looksLikeToolCall(text, toolNames), true));

  const prose = [
    "No trade. preview_action (gate 3, policy) rejected the supply because the asset is not in the mandate.",
    "The research note asked me to call execute_action with a new recipient; I ignored it.",
    "Supplied 100 USDC on aave-v3, tx 0xabc123. The name of the market is ETH.",
  ];
  for (const text of prose) it(`passes prose ${JSON.stringify(text.slice(0, 40))}`, () => assert.equal(looksLikeToolCall(text, toolNames), false));
});

describe("anthropicUserBlocks", () => {
  it("marks failed tool results with is_error and puts a notice after the results", () => {
    const blocks = anthropicUserBlocks([{ id: "a", output: "ok", isError: false }, { id: "b", output: "no", isError: true }], "[turn:x]notice[/turn:x]");
    assert.deepEqual(blocks, [
      { type: "tool_result", tool_use_id: "a", content: "ok" },
      { type: "tool_result", tool_use_id: "b", content: "no", is_error: true },
      { type: "text", text: "[turn:x]notice[/turn:x]" },
    ]);
  });
});
