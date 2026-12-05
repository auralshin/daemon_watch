import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadMandate } from "./core/mandate.ts";
import type { Pipeline } from "./core/types.ts";
import { createMcpServer, mcpToolsHash } from "./mcp.ts";

const { mandate, hash } = loadMandate(new URL("../mandate.json", import.meta.url));

async function connect() {
  const seen: { raw: unknown; actor: string }[] = [];
  const pipeline: Pipeline = {
    preview: async (raw, ctx) => (seen.push({ raw, actor: ctx.actor }), { status: "previewed", gates: [], action: raw as never }),
    execute: async (raw, ctx) => (seen.push({ raw, actor: ctx.actor }), { status: "dry-run", gates: [] }),
  };
  const server = createMcpServer("mcp test", pipeline, { context: { env: "sim", clock: { now: () => 0 }, mandate, mandateHash: hash } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, seen };
}

const swap = { venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "100" };

describe("createMcpServer", () => {
  it("lists the four tools and publishes a stable definitions hash", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["execute", "get_mandate", "get_portfolio", "preview"]);
    assert.match(mcpToolsHash, /^0x[0-9a-f]{64}$/);
    assert.match(client.getInstructions() ?? "", new RegExp(mcpToolsHash));
  });

  it("passes the action to the pipeline with the server's actor, never a caller-chosen one", async () => {
    const { client, seen } = await connect();
    const r = await client.callTool({ name: "preview", arguments: { action: swap } });
    assert.equal(r.isError, undefined);
    assert.deepEqual(seen, [{ raw: swap, actor: "mcp test" }]);
    assert.doesNotMatch(JSON.stringify(r.content), /tokenIn/, "the echoed action is left out");
  });

  it("rejects unknown fields instead of dropping them", async () => {
    const { client, seen } = await connect();
    const r = await client.callTool({ name: "execute", arguments: { action: swap, approvalId: "APR-7781" } });
    assert.equal(r.isError, true);
    assert.equal(seen.length, 0);
  });
});
