// The route table: first match wins. Every body is parsed here into a typed value before any handler acts on it.
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { checkModel } from "../agent/providers.ts";
import type { AdapterRegistry } from "../core/pipeline.ts";
import type { LivePortfolio } from "../core/portfolio.ts";
import { wallClock, type Pipeline, type Portfolio } from "../core/types.ts";
import { createMcpServer, type McpDeps } from "../mcp.ts";
import type { ChannelResult, Notifier } from "../notify/notify.ts";
import { verifyApprovalLinkToken, type ApprovalStore } from "../security/approvals.ts";
import type { MemoryStore } from "../security/memory.ts";
import { cleanDeep, safeText } from "../security/secrets.ts";
import { PaperConfigSchema, RunConfigSchema, sim } from "../sim/api.ts";
import { blackScholes } from "../sim/pricing/black-scholes.ts";
import type { PaperConfig, PaperHandle, RunConfig, RunResult } from "../sim/types.ts";
import { applyScenario, refreshOracles, scenarioList, setOraclePrice, setPaused } from "./admin.ts";
import { actorContext, config } from "./config.ts";
import type { createDemo } from "./demo.ts";
import { addPaper, clientIp, createLimiter, isLocalCaller, trimRun } from "./edge.ts";
import { feedSince, record } from "./feed.ts";
import { HttpError, bearerOk, json, page, parse, publicError, readBody, readJson } from "./http.ts";
import type { createRuns } from "./runs.ts";
import { agentRunAllowed, approvePage, linkToken, openOrdersView, resumeBlocked, sessionEntries, sessionList, watchView, type createAnalytics } from "./serve-api.ts";
import type { createSse } from "./sse.ts";

type App = ReturnType<typeof createSse> & ReturnType<typeof createRuns> & {
  appState: { get(): Promise<unknown>; write<R>(change: () => Promise<R>): Promise<R> };
  portfolio: LivePortfolio;
  publicPortfolio: (pf: Portfolio) => Portfolio;
  adapters: AdapterRegistry;
  pipeline: Pipeline;
  /** The pipeline for anonymous callers: it marks each action as a public caller's. */
  publicPipeline: Pipeline;
  memory: MemoryStore;
  approvals: ApprovalStore;
  notified: Map<string, (ChannelResult & { at: number })[]>;
  notifier?: Notifier;
  analytics: ReturnType<typeof createAnalytics>;
  demo: ReturnType<typeof createDemo>;
  context: McpDeps["context"];
  mandateView: NonNullable<McpDeps["mandate"]>;
  /** The built web app. server.ts resolves it: the path is relative to that file. */
  staticDir: URL;
};

export function createRouter(app: App) {
  const { appState, portfolio, publicPortfolio, adapters, stream, broadcast, pipeline, publicPipeline, memory, approvals, notified, notifier, analytics, agentRuns, simRuns, paper, keepLast, startRun, busy, watcher, demo, context, mandateView, staticDir } = app;

  // ---------- body schemas ----------
  const finite = z.number().finite();
  const Bodies = {
    ticket: z.strictObject({ action: z.unknown() }),
    ticketExecute: z.strictObject({ action: z.unknown(), approvalId: z.string().max(64).optional() }),
    memory: z.strictObject({ decision: z.enum(["accept", "reject"]) }),
    approval: z.strictObject({ decision: z.enum(["approved", "rejected"]) }),
    agent: z.strictObject({ provider: z.enum(["anthropic", "openai", "oss"]), model: z.string().min(1).max(100), task: z.string().max(1000).optional(), poisoned: z.boolean().optional() }),
    pause: z.strictObject({ paused: z.boolean() }),
    watch: z.strictObject({ running: z.boolean() }),
    scenario: z.strictObject({ id: z.enum(scenarioList().map((s) => s.id) as [string, ...string[]]) }),
    oracle: z.strictObject({ symbol: z.enum(["USDC", "WETH", "WBTC"]), price: finite.positive() }),
    run: RunConfigSchema,
    paper: PaperConfigSchema,
    bs: z.object({ S: z.coerce.number().positive(), K: z.coerce.number().positive(), T: z.coerce.number().positive().max(30), vol: z.coerce.number().positive().max(10), r: z.coerce.number().min(-1).max(1), type: z.enum(["call", "put"]) }),
  };

  const requireAdmin = (req: IncomingMessage) => {
    if (!bearerOk(req, config.adminToken)) throw new HttpError(401, "admin token required");
  };

  const limiter = createLimiter();
  setInterval(limiter.sweep, 60_000).unref();
  function limit(ip: string, bucket: keyof typeof config.limits) {
    if (limiter.over(bucket, ip, config.limits[bucket])) throw new HttpError(429, "slow down");
  }

  async function mcp(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") return json(res, 405, { error: "use POST" });
    const server = createMcpServer("mcp agent", pipeline, { context, portfolio: portfolio.get, mandate: mandateView });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, await readJson(req));
  }

  const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json" };
  const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://api.hyperliquid.xyz wss://api.hyperliquid.xyz https://api.hyperliquid-testnet.xyz wss://api.hyperliquid-testnet.xyz; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

  async function serveStatic(p: string, res: ServerResponse) {
    const file = p === "/" ? "index.html" : p.slice(1);
    // WHATWG URL has already collapsed dot segments; this admits only flat names or assets/<name>.
    if (!/^(assets\/)?[\w.-]+$/.test(file) || file.includes("..")) return json(res, 404, { error: "not found" });
    let data: Buffer;
    try {
      data = await readFile(new URL(file, staticDir));
    } catch {
      return json(res, 404, { error: "not found" });
    }
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "cache-control": file.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      ...(file.endsWith(".html") ? { "content-security-policy": CSP, "referrer-policy": "no-referrer" } : {}),
    });
    res.end(data);
  }

  // ---------- routes ----------
  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    const ip = clientIp(req, config.trustProxy);
    const post = req.method === "POST";
    const seg = (prefix: string) => {
      if (!p.startsWith(prefix)) return undefined;
      try {
        return decodeURIComponent(p.slice(prefix.length));
      } catch {
        throw new HttpError(400, "malformed path");
      }
    };

    if (p === "/healthz") return json(res, 200, { ok: true });
    if (p === "/api/state") return json(res, 200, await appState.get());
    if (p === "/api/portfolio") return json(res, 200, publicPortfolio(await portfolio.get()));
    if (p === "/api/orders") return json(res, 200, await openOrdersView(adapters));
    if (p === "/api/stream") return stream(req, res, ip);
    if (p === "/api/feed") return json(res, 200, feedSince(Number(url.searchParams.get("after")) || 0));

    // Human ticket: anyone may preview; executing needs the admin token typed into the UI at runtime.
    if (p === "/api/ticket/preview" && post) {
      limit(ip, "preview");
      const b = await parse(req, Bodies.ticket);
      return json(res, 200, await pipeline.preview(b.action, actorContext("operator ui")));
    }
    if (p === "/api/ticket/execute" && post) {
      requireAdmin(req);
      const b = await parse(req, Bodies.ticketExecute);
      return json(res, 200, await pipeline.execute(b.action, { ...actorContext("operator ui"), approvalId: b.approvalId }));
    }

    // Agent-facing API: any framework can call it. Same gates as MCP. The actor comes from the route, never a header.
    if (p === "/mcp" || p === "/api/preview" || p === "/api/execute") {
      if (!(config.agentToken ? bearerOk(req, config.agentToken) : isLocalCaller(req))) return json(res, 401, { error: "agent token required" });
      if (p === "/mcp") return mcp(req, res);
      if (!post) return json(res, 405, { error: "use POST" });
      const action = await readJson(req);
      const ctx = actorContext("api agent");
      return json(res, 200, p === "/api/preview" ? await pipeline.preview(action, ctx) : await pipeline.execute(action, ctx));
    }

    if (p === "/api/memory") return json(res, 200, memory.all());
    const memId = seg("/api/memory/");
    if (memId && post) {
      requireAdmin(req);
      const b = await parse(req, Bodies.memory);
      return memory.review(memId, b.decision) ? json(res, 200, { ok: true }) : json(res, 404, { error: "unknown memory entry" });
    }
    if (p === "/api/approvals") return json(res, 200, approvals.list().map((a) => (notified.has(a.id) ? { ...a, notified: notified.get(a.id) } : a)));
    const apprId = seg("/api/approvals/");
    if (apprId && post) {
      requireAdmin(req);
      const b = await parse(req, Bodies.approval);
      const a = approvals.decide(apprId, b.decision, "operator");
      if (!a) return json(res, 404, { error: "no pending approval with that id" });
      record({ actor: "operator", kind: "admin", status: "info", summary: `approval ${a.id} ${b.decision}: ${a.summary}` });
      return json(res, 200, a);
    }

    // One-click links from webhook, Telegram and Slack notices. GET only shows the decision; the page's POST makes it.
    if (p === "/approve") {
      const secret = config.notify?.secrets.linkSecret;
      if (!notifier || !secret) return json(res, 404, { error: "not found" });
      limit(ip, "demo");
      if (req.method === "GET") {
        const token = url.searchParams.get("token") ?? "";
        const claim = verifyApprovalLinkToken(token, secret, wallClock.now());
        const a = claim && approvals.list().find((x) => x.id === claim.id);
        if (!claim || !a) return page(res, 400, approvePage({ title: "This link is not valid", lines: ["It is malformed or expired, or this server holds no such approval."] }));
        const summary = safeText(a.summary, 200);
        if (a.status !== "pending") return page(res, 409, approvePage({ title: `Already ${a.status}`, lines: [summary] }));
        return page(res, 200, approvePage({
          title: claim.decision === "approved" ? "Approve this action?" : "Reject this action?",
          lines: [summary, `notional $${Math.round(a.usdNotional)}`, `approval ${a.id}, expires ${new Date(a.expiresAt).toISOString()}`],
          token,
          decision: claim.decision,
        }));
      }
      if (!post) return json(res, 405, { error: "use GET or POST" });
      const token = linkToken(await readBody(req, 4_000), req.headers["content-type"]);
      // Single use: decideByLink only moves a pending, unexpired approval.
      const a = token ? approvals.decideByLink(token, secret, "approval link") : undefined;
      if (!a) return page(res, 409, approvePage({ title: "Nothing was decided", lines: ["The link is invalid or expired, or the approval was already decided."] }));
      const summary = safeText(a.summary, 200);
      record({ actor: "approval link", kind: "admin", status: "info", summary: `approval ${a.id} ${a.status}: ${summary}` });
      if (a.status !== "approved") return page(res, 200, approvePage({ title: "Rejected", lines: [summary, "Nothing was sent."] }));
      // The approved action runs through every gate again, bound to this approval.
      const r = await pipeline.execute((a.action as { action?: unknown }).action, { ...actorContext("approval link"), approvalId: a.id });
      return page(res, 200, approvePage({ title: `Approved: ${r.status}`, lines: [summary, ...(r.reason ? [r.reason] : [])] }));
    }

    // Saved CLI conversations are the operator's own prose: this machine or the admin token only.
    if (p === "/api/sessions" || p.startsWith("/api/sessions/")) {
      if (!isLocalCaller(req) && !bearerOk(req, config.adminToken)) return json(res, 401, { error: "saved sessions are readable from this machine or with the admin token" });
      if (!config.home) return json(res, 404, { error: "no home directory: start the server with mandate serve" });
      if (p === "/api/sessions") return json(res, 200, cleanDeep(sessionList(config.home.sessions)));
      try {
        return json(res, 200, cleanDeep(sessionEntries(config.home.sessions, seg("/api/sessions/")!)));
      } catch (e) {
        return json(res, 404, { error: publicError(e) });
      }
    }
    if (p === "/api/analytics") return json(res, 200, analytics.view(feedSince(0)));
    if (p === "/api/watch") return json(res, 200, watchView(watcher));
    if ((p === "/api/watch/start" || p === "/api/watch/stop") && post) {
      requireAdmin(req);
      if (!watcher) return json(res, 404, { error: "watch mode is not configured: add a watch block to config.json" });
      if (p === "/api/watch/start") watcher.start();
      else await watcher.stop();
      return json(res, 200, watcher.status());
    }

    if (p === "/api/sim/strategies") return json(res, 200, sim.strategies());
    if (p === "/api/sim/scenarios") return json(res, 200, sim.scenarios());
    if (p === "/api/sim/run" && post) {
      limit(ip, "sim");
      const cfg = await parse(req, Bodies.run);
      if ([...simRuns.values()].filter((r) => !r.result && !r.error).length >= 2) throw new HttpError(429, "two backtests are already running");
      const runId = randomBytes(8).toString("hex");
      const run: { result?: RunResult; error?: string } = {};
      let reported = 0;
      const onProgress = (progress: number) => {
        if (progress - reported < 0.05) return;
        reported = progress;
        broadcast("sim", { runId, progress });
      };
      sim.runBacktest(cfg as RunConfig, onProgress).then(
        (r) => ((run.result = trimRun(r)), broadcast("sim", { runId, progress: 1 })),
        (e: unknown) => ((run.error = publicError(e)), broadcast("sim", { runId, progress: 1, error: run.error })),
      );
      simRuns.set(runId, run);
      keepLast(simRuns, 10);
      return json(res, 200, { runId });
    }
    const simId = seg("/api/sim/runs/");
    if (simId) {
      const run = simRuns.get(simId);
      if (!run) return json(res, 404, { error: "unknown run" });
      const r = run.result;
      if (r) return json(res, 200, r.error ? { ...r, error: safeText(r.error, 300) } : r);
      return json(res, 200, run.error ? { status: "error", error: run.error } : { status: "running" });
    }
    if (p === "/api/sim/paper" && post) {
      limit(ip, "sim");
      const cfg = await parse(req, Bodies.paper);
      if ([...paper.values()].filter((h) => h.snapshot().running).length >= 3) throw new HttpError(429, "three paper sessions are already running");
      let h: PaperHandle;
      try {
        h = sim.startPaper(cfg as PaperConfig, (x) => broadcast("sim", { runId: x.id, progress: x.snapshot().equity.at(-1) }));
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      // Two hours: a tab left open cannot hold one of the three slots for long.
      addPaper(paper, h, 20, 7_200_000);
      return json(res, 200, { id: h.id });
    }
    const paperPath = seg("/api/sim/paper/");
    if (paperPath) {
      const [id, action] = paperPath.split("/");
      const h = paper.get(id);
      if (!h) return json(res, 404, { error: "unknown paper session" });
      if (action === "stop" && post) {
        h.stop();
        return json(res, 200, { ok: true });
      }
      const snap = h.snapshot();
      return json(res, 200, snap.error ? { ...snap, error: safeText(snap.error, 300) } : snap);
    }
    if (p === "/api/pricing/black-scholes") {
      const q = Bodies.bs.safeParse(Object.fromEntries(url.searchParams));
      if (!q.success) return json(res, 400, { error: q.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      return json(res, 200, blackScholes(q.data));
    }

    if (p === "/api/agent/run" && post) {
      if (!agentRunAllowed(config, (t) => bearerOk(req, t)))
        return json(res, 401, { error: config.agentToken || config.adminToken ? "admin or agent token required: runs here can execute trades" : "set ADMIN_TOKEN or AGENT_TOKEN: runs here can execute trades (DRY_RUN=false or allowMainnet)" });
      const b = await parse(req, Bodies.agent);
      const err = checkModel(b.provider, b.model);
      if (err) throw new HttpError(400, err);
      if (busy()) throw new HttpError(429, "an agent run is already in progress, try again shortly");
      limit(ip, "agent");
      return json(res, 200, { runId: startRun(b, publicPipeline).runId });
    }
    const agentId = seg("/api/agent/runs/");
    if (agentId) {
      const run = agentRuns.get(agentId);
      return run ? json(res, 200, run) : json(res, 404, { error: "unknown run" });
    }

    if (p.startsWith("/api/admin/") && post) {
      requireAdmin(req);
      portfolio.invalidate();
      return appState.write(async () => {
        if (p === "/api/admin/pause") {
          const next = (await parse(req, Bodies.pause)).paused;
          const r = await setPaused(next).catch((e: unknown) => {
            const blocked = next ? undefined : resumeBlocked(e, config.deployment.registry);
            throw blocked ? new HttpError(409, blocked) : e;
          });
          void notifier?.send({ type: "kill-switch", paused: r.paused, by: "operator" });
          return json(res, 200, r);
        }
        if (p === "/api/admin/watch") {
          if (!watcher) return json(res, 404, { error: "watch mode is not configured: add a watch block to config.json" });
          if ((await parse(req, Bodies.watch)).running) watcher.start();
          else await watcher.stop();
          return json(res, 200, watcher.status());
        }
        if (p === "/api/admin/scenario") return json(res, 200, await applyScenario((await parse(req, Bodies.scenario)).id));
        if (p === "/api/admin/oracle") {
          const b = await parse(req, Bodies.oracle);
          return json(res, 200, await setOraclePrice(b.symbol, b.price));
        }
        if (p === "/api/admin/refresh-oracles") return json(res, 200, await refreshOracles());
        return json(res, 404, { error: "unknown admin action" });
      });
    }

    const stepId = seg("/api/demo/");
    if (stepId && post) {
      const step = Object.hasOwn(demo, stepId) ? demo[stepId] : undefined;
      if (!step) return json(res, 404, { error: "unknown demo step" });
      if (step.admin) requireAdmin(req);
      // The public pays the demo rate limit; an operator holding the admin token does not.
      if (!bearerOk(req, config.adminToken)) limit(ip, "demo");
      portfolio.invalidate();
      return json(res, 200, await step.run());
    }

    if (req.method === "GET" && !p.startsWith("/api/")) return serveStatic(p, res);
    json(res, 404, { error: "not found" });
  }

  return route;
}
