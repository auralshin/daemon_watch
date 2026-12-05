// Stdio MCP for local agents. It forwards to the running harness over HTTP, so rate limits, approvals
// and the feed stay in one process and this process holds no keys.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Pipeline, PipelineResult, Portfolio } from "./core/types.ts";
import { defaultContext } from "./agent/tools.ts";
import { createMcpServer } from "./mcp.ts";

const base = process.env.HARNESS_URL ?? "http://127.0.0.1:8787";
const headers: Record<string, string> = { "content-type": "application/json", ...(process.env.AGENT_TOKEN ? { authorization: `Bearer ${process.env.AGENT_TOKEN}` } : {}) };

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`harness ${path} returned ${res.status}`);
  }
}

const remote: Pipeline = {
  preview: (raw) => call<PipelineResult>("/api/preview", raw),
  execute: (raw) => call<PipelineResult>("/api/execute", raw),
};

await createMcpServer(`mcp ${process.env.AGENT_NAME ?? "stdio-agent"}`, remote, {
  context: defaultContext(),
  mandate: async () => (await call<{ mandate: unknown }>("/api/state")).mandate,
  portfolio: () => call<Portfolio>("/api/portfolio"),
}).connect(new StdioServerTransport());
