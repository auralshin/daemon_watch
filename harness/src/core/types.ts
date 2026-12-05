// Shared contracts between the gate pipeline, venue adapters, the simulator, the agent and the UI API.
// Every module depends on this file, so change it only with all owners in mind.
import type { Mandate } from "./mandate.ts";

/** An installed venue's id, such as "aave-v3". Plugins add venues, so it is any string matching VENUE_ID. */
export type VenueId = string;
export const VENUE_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
export type VenueKind = "spot" | "lending" | "perp";
/** live: real chain or venue. paper: live prices, simulated fills. sim: simulated prices and fills. */
export type Env = "live" | "paper" | "sim";

// The kind fixes the action types, so tools, UI and simulator work with any venue of that kind.
export type SwapAction = { venue: VenueId; type: "swap"; tokenIn: string; tokenOut: string; amountIn: string; recipient?: string };
/** A liquidity position in a price range; live, it goes through GuardedLiquidityRouter and stays owned by the account. */
export type LpAction = { venue: VenueId; type: "lp-add" | "lp-remove"; pair: [string, string]; lowerPx: string; upperPx: string; amountUsd: string };
export type LendingAction = {
  venue: VenueId;
  type: "supply" | "withdraw" | "borrow" | "repay" | "collateral";
  asset: string;
  /** Decimal string in whole units. "max" is accepted only for withdraw and repay. Ignored for collateral. */
  amount: string;
  /** For type "collateral". */
  enabled?: boolean;
  /** Must equal the agent account. Accepted only so an injected value is rejected loudly. */
  onBehalfOf?: string;
};
export type PerpOrderAction = {
  venue: VenueId;
  type: "order";
  market: string;
  side: "buy" | "sell";
  /** Base-asset size, decimal string. */
  size: string;
  orderType: "limit" | "ioc" | "alo";
  /** Required for limit and alo. For ioc the harness derives a protected limit from the mid and the slippage cap. */
  price?: string;
  reduceOnly?: boolean;
};
export type PerpCancelAction = { venue: VenueId; type: "cancel"; market: string; cloid: string };
export type PerpLeverageAction = { venue: VenueId; type: "leverage"; market: string; leverage: number };

export type SpotAction = SwapAction | LpAction;
export type PerpAction = PerpOrderAction | PerpCancelAction | PerpLeverageAction;
export type Action = (SpotAction | LendingAction | PerpAction) & { rationale?: string };
export type ActionType = Action["type"];
type KindActions = { spot: SpotAction; lending: LendingAction; perp: PerpAction };
export type ActionOf<K extends VenueKind> = KindActions[K] & { rationale?: string };

export const KIND_TYPES = {
  spot: ["swap", "lp-add", "lp-remove"],
  lending: ["supply", "withdraw", "borrow", "repay", "collateral"],
  perp: ["order", "cancel", "leverage"],
} as const satisfies Record<VenueKind, readonly ActionType[]>;

export type Gate = { n: number; name: string; pass: boolean; detail: string };
export type GateOutcome = { pass: true; detail: string } | { pass: false; detail: string; nearest?: string };

export type Position = {
  venue: VenueId;
  kind: VenueKind;
  label: string;
  /** Underlying asset symbol for exposure netting (WETH and ETH both net as ETH). */
  asset: string;
  /** Signed USD value: negative for debt or short exposure. */
  usd: number;
  detail: Record<string, string | number | boolean>;
};

/** What a venue knows about the account, for portfolio-level risk. */
export type VenueSnapshot = {
  venue: VenueId;
  env: Env;
  label: string;
  positions: Position[];
  /** Lending only. Infinity when there is no debt. */
  healthFactor?: number;
  /** Perps only: gross notional over account value. */
  leverage?: number;
  /** Perps only: smallest % move to any position's liquidation price. */
  liquidationDistancePct?: number;
  /** Venue-level account value in USD (equity for perps, net for lending). */
  equityUsd?: number;
  error?: string;
};

export type Built = { venue: VenueId; action: Action; usdNotional: number; summary: string; payload: unknown };
export type SimOutcome = { pass: boolean; detail: string; expected?: Record<string, string | number> };
export type Submitted = { ref: string; txHash?: string };
export type Reconciled = { pass: boolean; detail: string; fill?: Record<string, string | number> };

/** Injected everywhere time matters, so the simulator can replay the same gates on simulated time. */
export type Clock = { now(): number };
export const wallClock: Clock = { now: () => Date.now() };

/** Passed to every gate. `actor` is the authenticated caller (never taken from model text). */
export type ActorContext = {
  actor: string;
  env: Env;
  clock: Clock;
  mandate: Mandate;
  mandateHash: `0x${string}`;
  /** Set by the server for anonymous callers (demo steps, visitors' agent runs): they share a capped part of the daily turnover. */
  publicCaller?: boolean;
};

/**
 * One venue. The pipeline calls these in order for gates 3-8; any failure stops the action.
 * Adapters pin every destination (recipient, onBehalfOf, to) to the agent account themselves.
 */
export interface VenueAdapter<A extends Action = Action> {
  id: VenueId;
  kind: VenueKind;
  label: string;
  env: Env;
  /** Action types this venue accepts. */
  types: readonly A["type"][];
  /** Gate 3: scope checks against the mandate. */
  policy(a: A, ctx: ActorContext): Promise<GateOutcome>;
  /**
   * Gate 4: venue risk (notional, health factor, leverage, price band). Fails closed on missing data.
   * exposureDeltaUsd: change in gross exposure (negative for an exit into a stablecoin); default +usdNotional.
   */
  risk(a: A, ctx: ActorContext): Promise<GateOutcome & { usdNotional?: number; exposureDeltaUsd?: number }>;
  /** Gate 5: harness-built payload. */
  build(a: A, ctx: ActorContext): Promise<Built>;
  /** Gate 6: simulate the real outcome. */
  simulate(b: Built, ctx: ActorContext): Promise<SimOutcome>;
  /** Gate 7. */
  submit(b: Built, ctx: ActorContext): Promise<Submitted>;
  /** Gate 8: confirm from the chain or venue, never from the agent. */
  reconcile(s: Submitted, b: Built, ctx: ActorContext): Promise<Reconciled>;
  snapshot(): Promise<VenueSnapshot>;
  /**
   * Risk-reducing actions (repay, reduce-only, cancel, withdraw with no debt) keep a path open when risk inputs are missing.
   * May be async so it can read fresh state; the pipeline awaits it before gates 2-3, and a throw counts as false.
   */
  riskReducing(a: A): boolean | Promise<boolean>;
}

export type PipelineStatus = "previewed" | "executed" | "rejected" | "dry-run" | "reverted" | "error" | "needs-approval";
export type PipelineResult = {
  status: PipelineStatus;
  gates: Gate[];
  action?: Action;
  usdNotional?: number;
  nearest?: string;
  approvalId?: string;
  txHash?: string;
  ref?: string;
  fill?: Record<string, string | number>;
  reason?: string;
};

/** The one entry point every caller uses: agents (MCP, REST, built-in), the UI ticket, strategies and the simulator. */
export interface Pipeline {
  preview(raw: unknown, ctx: ActorContext): Promise<PipelineResult>;
  /** approvalId: a server-side approval for exactly this action, for actions above the auto-approve size. */
  execute(raw: unknown, ctx: ActorContext & { approvalId?: string }): Promise<PipelineResult>;
}

export type ExposureRow = { asset: string; spotUsd: number; lendingUsd: number; perpUsd: number; lpUsd: number; netUsd: number };
export type Portfolio = {
  asOf: number;
  navUsd: number;
  grossExposureUsd: number;
  venues: VenueSnapshot[];
  exposure: ExposureRow[];
  risk: { minHealthFactor: number | null; nearestLiquidationPct: number | null; drawdown24hPct: number; breaker: "ok" | "warn" | "tripped" };
};
