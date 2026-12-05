// The public surface for venue plugin authors (mandate-harness/sdk). Hosts load plugins with ./loader.ts;
// the conformance battery is ./testing/conformance.ts (kept out of here because it imports node:test).
export { defineVenue, defineExtension, requireEvm } from "./define.ts";
export { spotVenue, type SpotConnector } from "./kits/spot.ts";
export { lendingVenue, type LendingAccount, type LendingAsset, type LendingConnector, type LendingSim } from "./kits/lending.ts";
export { perpVenue, isolatedLiqDistancePct, type PerpAccount, type PerpBookLevel, type PerpConnector, type PerpMarket, type PerpPosition } from "./kits/perp.ts";
export type { Extension, Secrets, VenueContext, VenuePlugin } from "./types.ts";
export { LendingLimitsSchema, PerpLimitsSchema, SpotLimitsSchema, STANDARD_LIMITS, type LendingLimits, type LimitsOf, type PerpLimits, type SpotLimits } from "../core/mandate.ts";
export { ActionSchemaFor } from "../core/pipeline.ts";
export { KIND_TYPES, VENUE_ID } from "../core/types.ts";
export type {
  Action,
  ActionOf,
  ActionType,
  ActorContext,
  Built,
  Clock,
  Env,
  GateOutcome,
  LendingAction,
  LpAction,
  PerpAction,
  PerpCancelAction,
  PerpLeverageAction,
  PerpOrderAction,
  Position,
  Reconciled,
  SimOutcome,
  SpotAction,
  Submitted,
  SwapAction,
  VenueAdapter,
  VenueId,
  VenueKind,
  VenueSnapshot,
} from "../core/types.ts";
export type { Strategy } from "../sim/types.ts";
