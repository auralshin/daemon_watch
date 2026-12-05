// The harness as MCP tools. Any MCP-capable agent can drive it; none of them hold keys.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { keccak256, stringToBytes } from "viem";
import { z } from "zod";
import { isExpired } from "./core/mandate.ts";
import { ActionSchema } from "./core/pipeline.ts";
import type { Pipeline, Portfolio } from "./core/types.ts";
import { toolResultText } from "./security/markers.ts";
import { defaultContext, resultView, type RunContext } from "./agent/tools.ts";

const none = z.strictObject({});
// The strict schema instance, not `.shape`: the SDK would otherwise drop unknown fields instead of rejecting them.
const actionInput = z.strictObject({ action: ActionSchema });

const TOOLS = {
  get_mandate: { description: "Call first. The human-approved mandate: venues, assets, caps, health-factor floor, leverage cap, auto-approve size; its hash and whether it is active.", input: none },
  get_portfolio: { description: "Call before sizing an action. Positions per venue, health factors, perp leverage and liquidation distance, gross exposure, NAV and the drawdown breaker.", input: none },
  preview: { description: "Run one typed action through every harness check (schema, rate limit, policy, risk, build, simulation) without executing it. Call before every execute.", input: actionInput },
  execute: {
    description: "Run every check again, then submit with a session key that can only call guarded contracts or the paper venue. Above the auto-approve size the action waits for a human approval in the operator console.",
    input: actionInput,
  },
} as const;

/** Pin for the published tool definitions: any change to a name, description or schema changes it. */
export const mcpToolsHash = keccak256(
  stringToBytes(JSON.stringify(Object.entries(TOOLS).sort(([a], [b]) => a.localeCompare(b)).map(([name, t]) => ({ name, description: t.description, inputSchema: z.toJSONSchema(t.input) })))),
);

export type McpDeps = { context: RunContext; portfolio?: () => Promise<Portfolio>; mandate?: () => Promise<unknown> };

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: toolResultText(v) }] });

export function createMcpServer(actor: string, pipeline: Pipeline, deps: McpDeps = { context: defaultContext() }): McpServer {
  const ctx = { ...deps.context, actor };
  const server = new McpServer(
    { name: "mandate-harness", version: "2.0.0" },
    { instructions: `Mandate Harness. Every action passes the same gates as the built-in agent and the UI. Tool definitions hash ${mcpToolsHash}.` },
  );
  server.registerTool("get_mandate", { description: TOOLS.get_mandate.description, inputSchema: none }, async () =>
    text(
      deps.mandate
        ? await deps.mandate()
        : { mandate: ctx.mandate, mandateHash: ctx.mandateHash, status: isExpired(ctx.mandate, ctx.clock.now()) ? "expired" : "active" },
    ),
  );
  server.registerTool("get_portfolio", { description: TOOLS.get_portfolio.description, inputSchema: none }, async () =>
    deps.portfolio ? text(await deps.portfolio()) : { ...text({ error: "portfolio is not available" }), isError: true },
  );
  server.registerTool("preview", { description: TOOLS.preview.description, inputSchema: actionInput }, async ({ action }) => text(resultView(await pipeline.preview(action, ctx))));
  server.registerTool("execute", { description: TOOLS.execute.description, inputSchema: actionInput }, async ({ action }) => text(resultView(await pipeline.execute(action, ctx))));
  return server;
}
