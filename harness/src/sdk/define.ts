// defineVenue / defineExtension and the structural checks the loader runs on anything it imports.
import { KIND_TYPES, VENUE_ID, type VenueKind } from "../core/types.ts";
import type { Extension, VenueContext, VenuePlugin } from "./types.ts";

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object";
// Structural, not instanceof: a package may bring its own copy of zod.
const isSchema = (x: unknown) => isObj(x) && typeof x.safeParse === "function";

/** Throws a plain message naming the plugin when its shape is wrong. */
export function checkPlugin(p: unknown, from = "plugin"): asserts p is VenuePlugin {
  if (!isObj(p)) throw new Error(`${from}: a venue plugin must be an object`);
  const where = typeof p.id === "string" ? `venue "${p.id.slice(0, 40)}" (${from})` : from;
  if (typeof p.id !== "string" || !VENUE_ID.test(p.id)) throw new Error(`${where}: id must match ${VENUE_ID}`);
  if (typeof p.kind !== "string" || !Object.hasOwn(KIND_TYPES, p.kind)) throw new Error(`${where}: kind must be one of ${Object.keys(KIND_TYPES).join(", ")}`);
  if (typeof p.label !== "string" || !p.label.trim() || p.label.length > 80) throw new Error(`${where}: label must be 1-80 characters`);
  if (typeof p.create !== "function") throw new Error(`${where}: create must be a function`);
  for (const k of ["settings", "limits"]) if (p[k] !== undefined && !isSchema(p[k])) throw new Error(`${where}: ${k} must be a zod schema`);
}

export const isVenuePlugin = (x: unknown): boolean => isObj(x) && "kind" in x && "create" in x;
export const isStrategy = (x: unknown): boolean => isObj(x) && typeof x.onEvent === "function" && typeof x.id === "string";

export function defineVenue<K extends VenueKind, S = unknown>(p: VenuePlugin<K, S>): VenuePlugin<K, S> {
  checkPlugin(p);
  return p;
}

export function defineExtension(e: Extension): Extension {
  for (const [i, v] of (e.venues ?? []).entries()) checkPlugin(v, `${e.name ?? "extension"} venues[${i}]`);
  return e;
}

/** Chain clients for an EVM venue, or a clear error when the host has no chain configured. */
export function requireEvm(ctx: Pick<VenueContext, "id" | "evm">): NonNullable<VenueContext["evm"]> {
  if (!ctx.evm) throw new Error(`${ctx.id} needs an EVM chain (fork or live); none is configured`);
  return ctx.evm;
}
