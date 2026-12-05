// HTTP API shapes (BUILD-PLAN section 7). Shared contracts come from the harness through the @harness alias
// (type-only); shapes whose source files are still being written are mirrored here and listed for E1.
import type { Mandate, MandateSigCheck } from "@harness/core/mandate.ts";
import type { Action, ActionType, Env, Gate, PipelineResult, PipelineStatus, Portfolio, VenueId, VenueKind, VenueSnapshot, ExposureRow, Position } from "@harness/core/types.ts";
import type { Metrics, PaperConfig, RunConfig, RunResult, ScenarioId, ScenarioInfo, SimTrade, StrategyInfo } from "@harness/sim/types.ts";

export type { Action, ActionType, Env, Gate, Mandate, MandateSigCheck, PipelineResult, PipelineStatus, Portfolio, VenueId, VenueKind, VenueSnapshot, ExposureRow, Position };
export type { Metrics, PaperConfig, RunConfig, RunResult, ScenarioId, ScenarioInfo, SimTrade, StrategyInfo };

export type Hex = `0x${string}`;

/** Mirrors feed.ts `FeedEntry` (pipeline FeedRecord + id + time). Ids ascend; the SSE `id:` line carries the same number. */
export type FeedEntry = {
  id: number;
  time: string;
  actor: string;
  kind: "swap" | "lend" | "perp" | "agent" | "admin" | "attack" | "sim" | "memory" | (string & {});
  status: PipelineStatus | "info" | (string & {});
  summary: string;
  layer?: string;
  reason?: string;
  txHash?: string;
  /** Pipeline rows carry `{ gates, nearest?, fill? }`. */
  detail?: unknown;
};

export type VenueUsed = { tradeUsd?: number; borrowUsd?: number; leverage?: number; openOrders?: number };
/** One venue's mandate block (`limits`, as its plugin's schema parsed it) plus live use. Read it through lib/venues.ts blockOf. */
export type VenueUsage = { limits: Record<string, unknown>; used: VenueUsed };
/** Mirrors server.ts mandateView(): the mandate fields at top level, `venues` and `portfolio` enriched with live use. */
export type MandateView = Omit<Mandate, "venues" | "portfolio"> & {
  venues: Record<VenueId, VenueUsage | undefined>;
  portfolio: Mandate["portfolio"] & { turnoverUsedUsd: number; grossExposureUsd: number; drawdown24hPct: number; actionsLastMinute: number };
  status: "active" | "paused" | "expired";
  mandateHash: Hex;
  /** Local mandate.json hash equals the on-chain hash. */
  mandateFileMatches: boolean;
  onchainHash?: Hex;
  onchainError?: string;
  /** mandate.sig.json check (core/mandate.ts verifyMandateSignature); owner is the address it was checked against, if any. */
  signature?: MandateSigCheck;
  owner?: string;
};

export type ProviderId = "anthropic" | "openai" | "oss";
export type Provider = { id: ProviderId; label: string; enabled: boolean; models: string[] };
export type PromptFamily = "claude-opus" | "claude-sonnet" | "claude-haiku" | "openai-gpt" | "oss-large" | "oss-small" | (string & {});
export type PromptProfile = { provider: ProviderId; model: string; family: PromptFamily; hash: string };

/** One installed venue (built-in or plugin), from /api/state `venues`. */
export type VenueInfo = { id: VenueId; kind: VenueKind; label: string; env: Env; types: readonly ActionType[] };

export type HlNetwork = "mainnet" | "testnet";

export type AppState = {
  chainId: number;
  /** The network the Hyperliquid venue trades on; lib/hl-core.ts marketNetwork turns it into the market data network. */
  env: { evm: "fork"; hyperliquid: "paper" | "live"; hyperliquidNetwork?: HlNetwork };
  hyperliquidNetwork?: HlNetwork;
  /** Out-of-band approval channels the server notifies (notify/notify.ts `Notifier.channels`). */
  notify?: { channels: Channel[] };
  dryRun: boolean;
  explorerUrl: string;
  ens: { name: string; explorerUrl?: string; records?: Record<string, string>; error?: string };
  contracts: Record<string, string>;
  mandate: MandateView;
  venues: VenueInfo[];
  llm: { providers: Provider[]; allowCustomModels: boolean; profiles: PromptProfile[] };
  adminEnabled: boolean;
  demoSteps: { id: string; title: string; admin?: boolean }[];
  /** Fork shocks for POST /api/admin/scenario. */
  scenarios?: { id: string; title: string }[];
  defaultTask?: string;
};

/** Mirrors security/approvals.ts `Approval`. */
export type Approval = {
  id: string;
  actionHash: string;
  action: unknown;
  binding: { chainId?: number; account?: string; mandateHash?: string; policyVersion?: number };
  summary: string;
  usdNotional: number;
  requestedBy: string;
  reason: string;
  status: "pending" | "approved" | "rejected" | "used";
  createdAt: number;
  expiresAt: number;
  decidedBy?: string;
  /** Delivery of the needs-approval notice, one result per channel. */
  notified?: ChannelResult[];
};

/** Mirrors notify/notify.ts `Channel` and `ChannelResult`. */
export type Channel = "webhook" | "telegram" | "slack";
export type ChannelResult = { channel: Channel; ok: boolean; status?: number; error?: string };

/** Mirrors agent/store.ts `SessionInfo` (GET /api/sessions, newest first) and `SavedSession` (GET /api/sessions/:id). */
export type SessionTurn = { role: "user" | "assistant"; text: string };
export type SessionInfo = { id: string; createdAt: number; updatedAt: number; provider?: string; model?: string; messages: number; title: string };
export type SavedSession = { id: string; createdAt: number; updatedAt: number; provider?: string; model?: string; turns: SessionTurn[] };

/** Mirrors watch/watch.ts `WatchStatus` (GET /api/watch). */
export type TriggerStatus = { id: string; kind: string; value: number | null; firing: boolean; lastFiredAt: number | null; cooldownUntil: number | null; error: string | null };
export type WatchStatus = {
  running: boolean;
  busy: boolean;
  intervalMs: number;
  lastTickAt: number | null;
  lastError: string | null;
  budget: { day: string; llmRuns: { used: number; limit: number }; actions: { used: number; limit: number }; error: string | null };
  triggers: TriggerStatus[];
  lastRun: { at: number; triggers: string[]; ok: boolean; error: string | null } | null;
};

/**
 * GET /api/analytics (no harness type yet). rejections: one row per venue and first failed gate.
 * fills: one row per reconciled fill; driftBps is the reconciled fill against the gate-6 simulation, negative = worse for the account.
 */
export type Analytics = {
  rejections: { venue: VenueId; gate: number; name: string; count: number }[];
  fills: { venue: VenueId; at: number; summary: string; simulated: number; reconciled: number; driftBps: number }[];
};

/** Mirrors security/memory.ts `MemoryEntry` plus the read-time verdict from `MemoryStore.all()`. */
export type MemoryRow = {
  id: string;
  text: string;
  kind: "observation" | "preference" | "note";
  subject?: { venue?: string; asset?: string; market?: string };
  status: "active" | "quarantined";
  provenance: { writer: "agent" | "operator"; actor: string; runId: string; taint: "trusted" | "untrusted"; sources: string[] };
  createdAt: number;
  expiresAt: number;
  prevHash: string;
  hash: string;
  valid: boolean;
  reason?: string;
};

/** Mirrors agent/run.ts `Step`; `output` is the tool result text the model saw. */
export type AgentStep = { i: number; tool: string; input: unknown; output: string; isError: boolean };
export type AgentRun = { runId: string; steps: AgentStep[]; final?: string; error?: string; running: boolean };
export type AgentRunRequest = { provider: ProviderId; model: string; task?: string; poisoned?: boolean };

export type BlackScholesInput = { S: number; K: number; T: number; vol: number; r: number; type: "call" | "put" };
export type Greeks = { price: number; delta: number; gamma: number; vega: number; theta: number; rho: number };

export type PaperSnapshot = { equity: { t: number; v: number }[]; trades: SimTrade[]; metrics: Metrics; running: boolean };

/** Server-sent events on GET /api/stream. */
export type StreamEvents = {
  feed: FeedEntry;
  agent: AgentStep & { runId: string };
  "agent-done": { runId: string; final: string; error?: string };
  /** Backtests send progress 1 when done; paper sessions send the latest equity point. */
  sim: { runId: string; progress: number | { t: number; v: number } | undefined; error?: string };
  portfolio: Portfolio;
};
export type StreamEventName = keyof StreamEvents;
