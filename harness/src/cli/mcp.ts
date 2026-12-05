// mandate mcp: the harness as an MCP server over stdio, in this process, with the home mandate and venues.
// stdout is the protocol, so nothing else may write there. Held actions stay held: there is no human on this channel.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../mcp.ts";
import type { Host } from "../host/host.ts";

export async function mcpMode(host: Host): Promise<void> {
  const server = createMcpServer(`mcp ${process.env.AGENT_NAME ?? "stdio-agent"}`.slice(0, 40), host.pipeline, { context: host.context, portfolio: host.portfolio.get });
  await server.connect(new StdioServerTransport());
}
