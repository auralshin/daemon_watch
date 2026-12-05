// Plugin contracts: what a venue plugin declares and what the host hands it at start.
import type { z } from "zod";
import type { EvmDeps } from "../core/evm.ts";
import type { Clock, Env, VenueAdapter, VenueId, VenueKind } from "../core/types.ts";
import type { Strategy } from "../sim/types.ts";

/** A plugin's own secrets only: auth.json venues[id] first, then its namespaced env variable. */
export type Secrets = { get(name: string): string | undefined };

export type VenueContext<S = unknown> = {
  id: VenueId;
  label: string;
  env: Env;
  clock: Clock;
  /** Non-secret settings from config.json venues[id], parsed by the plugin's `settings` schema. */
  settings: S;
  secrets: Secrets;
  /** The account every destination is pinned to; absent when the host has none configured. */
  account?: string;
  /** Chain clients when an EVM chain is configured (fork or live). Never the owner's wallet. */
  evm?: Omit<EvmDeps, "ownerWallet">;
};

export type VenuePlugin<K extends VenueKind = VenueKind, S = unknown> = {
  id: VenueId;
  kind: K;
  label: string;
  settings?: z.ZodType<S>;
  /** Schema for this venue's mandate block; defaults to the kind's standard limits. */
  limits?: z.ZodType;
  /** Synchronous: a plugin that needs network setup does it lazily inside its connector. */
  create(ctx: VenueContext<S>): VenueAdapter;
};

export type Extension = { name?: string; venues?: VenuePlugin[]; strategies?: Strategy[]; prompts?: string[] };
