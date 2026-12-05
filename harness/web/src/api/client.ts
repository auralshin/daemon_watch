// Typed client for every JSON endpoint in BUILD-PLAN section 7 (/mcp is MCP streamable HTTP, not covered).
import { isSessionId, parseAnalytics, parseSession, parseSessions, parseWatch } from "./parse.ts";
import { clearAdminToken, getAdminToken } from "./token.ts";
import type {
  Action,
  AgentRun,
  AgentRunRequest,
  AppState,
  Approval,
  BlackScholesInput,
  FeedEntry,
  Greeks,
  MemoryRow,
  PaperConfig,
  PaperSnapshot,
  PipelineResult,
  Portfolio,
  RunConfig,
  RunResult,
  ScenarioInfo,
  StrategyInfo,
} from "./types.ts";

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}
export const isAuthError = (e: unknown): boolean => e instanceof ApiError && (e.status === 401 || e.status === 403);

type Auth = "none" | "admin" | { bearer: string };
type Opts = { method?: "GET" | "POST"; body?: unknown; auth?: Auth; signal?: AbortSignal };

async function request<T>(path: string, o: Opts = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  if (o.auth === "admin") {
    const token = getAdminToken();
    if (!token) throw new ApiError(401, "admin token required");
    headers.authorization = `Bearer ${token}`;
  } else if (o.auth && typeof o.auth === "object") headers.authorization = `Bearer ${o.auth.bearer}`;

  const res = await fetch(path, { method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), signal: o.signal });
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    if (o.auth === "admin" && (res.status === 401 || res.status === 403)) clearAdminToken();
    const msg = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `${res.status} ${res.statusText}`;
    throw new ApiError(res.status, msg.slice(0, 300), data);
  }
  return data as T;
}

/** Starts or stops watch mode; under /api/admin/ so the server's admin check covers it. */
export const WATCH_RUN = "/api/admin/watch";

const post = <T>(path: string, body: unknown = {}, auth: Auth = "none", signal?: AbortSignal) => request<T>(path, { method: "POST", body, auth, signal });
const enc = encodeURIComponent;

export const api = {
  state: (signal?: AbortSignal) => request<AppState>("/api/state", { signal }),
  portfolio: (signal?: AbortSignal) => request<Portfolio>("/api/portfolio", { signal }),
  feed: (after = 0, signal?: AbortSignal) => request<FeedEntry[]>(`/api/feed?after=${after}`, { signal }),
  /** Resting orders as each venue reports them now: `{ orders: [...] }`, left unparsed (screens/terminal/feed.ts parseVenueOrders reads it). */
  orders: (signal?: AbortSignal) => request<unknown>("/api/orders", { signal }),

  /** Anyone can preview through all gates (per-IP rate limit on the server). */
  ticketPreview: (action: Action, signal?: AbortSignal) => post<PipelineResult>("/api/ticket/preview", { action }, "none", signal),
  /** Needs the admin token. Pass the approvalId returned by a "needs-approval" result once a human approved it. */
  ticketExecute: (action: Action, approvalId?: string) => post<PipelineResult>("/api/ticket/execute", approvalId ? { action, approvalId } : { action }, "admin"),
  /** Agent REST path; needs the agent token when the server sets one. */
  agentPreview: (action: Action, agentToken?: string) => post<PipelineResult>("/api/preview", action, agentToken ? { bearer: agentToken } : "none"),
  agentExecute: (action: Action, agentToken?: string) => post<PipelineResult>("/api/execute", action, agentToken ? { bearer: agentToken } : "none"),

  memory: () => request<MemoryRow[]>("/api/memory"),
  memoryDecide: (id: string, decision: "accept" | "reject") => post<unknown>(`/api/memory/${enc(id)}`, { decision }, "admin"),
  approvals: (signal?: AbortSignal) => request<Approval[]>("/api/approvals", { signal }),
  approvalDecide: (id: string, decision: "approved" | "rejected") => post<unknown>(`/api/approvals/${enc(id)}`, { decision }, "admin"),

  simStrategies: () => request<StrategyInfo[]>("/api/sim/strategies"),
  simScenarios: () => request<ScenarioInfo[]>("/api/sim/scenarios"),
  simRun: (cfg: RunConfig) => post<{ runId: string }>("/api/sim/run", cfg),
  simResult: (runId: string, signal?: AbortSignal) => request<RunResult | { status: "running" } | { status: "error"; error: string }>(`/api/sim/runs/${enc(runId)}`, { signal }),
  paperStart: (cfg: PaperConfig) => post<{ id: string }>("/api/sim/paper", cfg),
  paperSnapshot: (id: string, signal?: AbortSignal) => request<PaperSnapshot>(`/api/sim/paper/${enc(id)}`, { signal }),
  paperStop: (id: string) => post<unknown>(`/api/sim/paper/${enc(id)}/stop`),
  blackScholes: (p: BlackScholesInput, signal?: AbortSignal) =>
    request<Greeks>(`/api/pricing/black-scholes?${new URLSearchParams({ S: String(p.S), K: String(p.K), T: String(p.T), vol: String(p.vol), r: String(p.r), type: p.type })}`, { signal }),

  /** One run at a time; steps arrive over SSE (`agent`, `agent-done`). A server that can trade wants a token: the admin token is sent whenever one is held. */
  agentRun: (req: AgentRunRequest) => post<{ runId: string }>("/api/agent/run", req, getAdminToken() ? "admin" : "none"),
  agentRunGet: (runId: string, signal?: AbortSignal) => request<AgentRun>(`/api/agent/runs/${enc(runId)}`, { signal }),

  adminPause: (paused: boolean) => post<unknown>("/api/admin/pause", { paused }, "admin"),
  adminScenario: (id: string) => post<unknown>("/api/admin/scenario", { id }, "admin"),
  adminOracle: (symbol: "USDC" | "WETH" | "WBTC", price: number) => post<unknown>("/api/admin/oracle", { symbol, price }, "admin"),
  adminRefreshOracles: () => post<unknown>("/api/admin/refresh-oracles", {}, "admin"),
  /** Saved CLI sessions (newest first) and one session's prose turns; read-only. */
  sessions: (signal?: AbortSignal) => request<unknown>("/api/sessions", { signal }).then(parseSessions),
  session: (id: string, signal?: AbortSignal) => (isSessionId(id) ? request<unknown>(`/api/sessions/${id}`, { signal }).then(parseSession) : Promise.reject(new ApiError(400, "not a session id"))),
  analytics: (signal?: AbortSignal) => request<unknown>("/api/analytics", { signal }).then(parseAnalytics),
  watch: (signal?: AbortSignal) => request<unknown>("/api/watch", { signal }).then(parseWatch),
  watchRun: (running: boolean) => post<unknown>(WATCH_RUN, { running }, "admin"),

  /** Scripted demo step; admin steps need the token (sent whenever one is held). */
  demo: (step: string) => post<unknown>(`/api/demo/${enc(step)}`, {}, getAdminToken() ? "admin" : "none"),
};

/** Polls a sim run until it finishes (or the signal aborts). */
export async function waitForRun(runId: string, opts: { intervalMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  for (;;) {
    const r = await api.simResult(runId, opts.signal);
    if ("runId" in r) return r;
    if (r.status === "error") throw new ApiError(500, r.error);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, opts.intervalMs ?? 500);
      opts.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(opts.signal?.reason);
      }, { once: true });
    });
  }
}
