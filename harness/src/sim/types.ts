// Public contract of the simulation engine. The engine (sim/*), the strategies (sim/strategies/*)
// and the server (/api/sim/*) all code against this file.
import type { Action, Clock, Gate, PipelineStatus, VenueId, VenueKind } from "../core/types.ts";

export type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };

export type SimEvent =
  | { kind: "bar"; t: number; market: string; bar: Bar }
  | { kind: "funding"; t: number; market: string; rateHourly: number }
  | { kind: "oracle"; t: number; asset: string; px: number; stale?: boolean }
  | { kind: "scenario"; t: number; id: string; phase: "start" | "end" }
  | { kind: "timer"; t: number; id: string };

/** History up to and including `now` only: no look-ahead. */
export interface MarketView {
  now(): number;
  markets(): string[];
  last(market: string): Bar | undefined;
  /** Most recent `n` bars, oldest first, ending at now. */
  history(market: string, n: number): Bar[];
  mid(market: string): number;
  fundingRateHourly(market: string): number;
  /** Simulated top of book: half-spread in bps around mid (widened by scenarios). */
  halfSpreadBps(market: string): number;
}

export type SimPosition = { market: string; venue: Action["venue"]; size: number; entryPx: number; usd: number };
export interface PortfolioView {
  equityUsd(): number;
  cashUsd(): number;
  positions(): SimPosition[];
  /** Resting simulated orders (market making). */
  openOrders(): { cloid: string; market: string; side: "buy" | "sell"; px: number; size: number }[];
  healthFactor(venue: VenueId): number;
  /** The venue this run trades for a kind (RunConfig.venues, else the built-in one). */
  venueOf?(kind: VenueKind): VenueId;
}

/** A strategy emits the SAME typed actions the live pipeline accepts. */
export interface Strategy<P extends Record<string, number | string | boolean> = Record<string, number | string | boolean>> {
  id: string;
  name: string;
  description: string;
  kind: "trend" | "mean-reversion" | "carry" | "lp" | "market-making" | "lending";
  defaults: P;
  /** Bars needed before the first decision. */
  warmup: number;
  /** Called on every event at or after warmup. Return zero or more intents. */
  onEvent(ev: SimEvent, mkt: MarketView, pf: PortfolioView, params: P): Action[];
}

export type StrategyInfo = Pick<Strategy, "id" | "name" | "description" | "kind" | "warmup"> & { defaults: Record<string, number | string | boolean> };

export type ScenarioId = "flash-crash" | "depeg" | "funding-spike" | "liquidity-vanish" | "oracle-stale" | "gap-through-stops" | "oct-10-cascade" | "capo-oracle-offset";
export type ScenarioInfo = { id: ScenarioId; name: string; description: string };

export type DataSpec =
  | { source: "hyperliquid"; market: string; interval: "1h" | "4h" | "1d"; start: number; end: number }
  | { source: "synthetic"; model: "gbm" | "merton"; market: string; startPx: number; bars: number; intervalMs: number; drift: number; vol: number; jumpIntensity?: number; jumpMean?: number; jumpVol?: number };

export type RunConfig = {
  seed: string;
  strategy: string;
  params?: Record<string, number | string | boolean>;
  data: DataSpec;
  /** at: epoch ms, or a fraction in [0, 1] of the data's time span. */
  scenarios?: { id: ScenarioId; at: number }[];
  initialCashUsd: number;
  feesBps: { taker: number; maker: number };
  /** true: every intent passes the real gate pipeline with the live mandate. false: unbounded baseline. */
  enforceMandate: boolean;
  /** Execution costs besides fees. Defaults: 1 bp half-spread, impactMult 1 (square-root impact; 0 = none). */
  frictions?: { halfSpreadBps?: number; impactMult?: number };
  /** Venue ids the simulated venues trade under, per kind. Defaults: hyperliquid, uniswap-v4, aave-v3. */
  venues?: Partial<Record<VenueKind, VenueId>>;
};

export type Metrics = {
  totalReturnPct: number;
  cagrPct: number;
  volAnnPct: number;
  sharpe: number;
  sortino: number;
  maxDrawdownPct: number;
  calmar: number;
  winRatePct: number;
  profitFactor: number;
  trades: number;
  turnoverUsd: number;
  feesUsd: number;
  fundingUsd: number;
  exposureTimePct: number;
  /** LP fee income and the LVR estimate (sigma^2/8 of value per year at full range) for the same positions. */
  lpFeesUsd?: number;
  lvrUsd?: number;
};

export type SimTrade = { t: number; action: Action; status: PipelineStatus; px?: number; size?: number; usd?: number; blockedGate?: Gate };

export type RunResult = {
  runId: string;
  config: RunConfig;
  status: "done" | "error";
  error?: string;
  equity: { t: number; v: number }[];
  drawdown: { t: number; v: number }[];
  /** The same run without the mandate, for the "ghost" curve. Present when enforceMandate is true. */
  baseline?: { t: number; v: number }[];
  trades: SimTrade[];
  metrics: Metrics;
  baselineMetrics?: Metrics;
  /** How many intents each gate stopped: the result no other backtester has. */
  gateRejections: Record<string, number>;
  scenarioMarkers: { t: number; id: ScenarioId; phase: "start" | "end" }[];
  dataHash: string;
};

/** Live mainnet prices, simulated fills, real gates. */
export type PaperConfig = Omit<RunConfig, "data" | "scenarios"> & { market: string; intervalMs: number };
export interface PaperHandle {
  id: string;
  stop(): void;
  snapshot(): { equity: { t: number; v: number }[]; trades: SimTrade[]; metrics: Metrics; running: boolean; error?: string };
}

/** Exported by sim/api.ts. */
export interface SimApi {
  strategies(): StrategyInfo[];
  scenarios(): ScenarioInfo[];
  /** onProgress: 0..1, for the server's `sim` SSE events. */
  runBacktest(cfg: RunConfig, onProgress?: (p: number) => void): Promise<RunResult>;
  startPaper(cfg: PaperConfig, onUpdate?: (h: PaperHandle) => void): PaperHandle;
  clock(start: number): Clock & { advanceTo(t: number): void };
}
