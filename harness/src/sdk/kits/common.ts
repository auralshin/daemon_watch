// Checks every kit applies the same way: the venue's mandate block, pinned destinations, fail closed on missing data.
import type { ActorContext, GateOutcome, VenueId, VenueSnapshot } from "../../core/types.ts";
import type { VenueContext } from "../types.ts";

export const ok = (detail: string) => ({ pass: true as const, detail });
export const no = (detail: string, nearest?: string): GateOutcome => (nearest ? { pass: false, detail, nearest } : { pass: false, detail });
export const usdText = (n: number) => `$${n.toFixed(2)}`;
export const bpsFrom = (px: number, ref: number) => Math.abs(px / ref - 1) * 10_000;

/** The venue's mandate block, or undefined when the mandate does not list the venue. */
export function limitsOf<L>(ctx: ActorContext, id: VenueId): L | undefined {
  return Object.hasOwn(ctx.mandate.venues, id) ? (ctx.mandate.venues[id] as L | undefined) : undefined;
}

/** A recipient or onBehalfOf must be the account itself; with no account configured, any destination fails. */
export function pinned(dest: string | undefined, account: string | undefined): boolean {
  return dest === undefined || (account !== undefined && dest.toLowerCase() === account.toLowerCase());
}

/** Finite and positive, or throw: gate 4 then fails closed unless the action reduces risk. */
export function need(x: unknown, what: string): number {
  if (typeof x !== "number" || !Number.isFinite(x) || x <= 0) throw new Error(`${what} is unavailable`);
  return x;
}

/** Finite and not negative, or throw. */
export function amountOf(x: unknown, what: string): number {
  if (typeof x !== "number" || !Number.isFinite(x) || x < 0) throw new Error(`${what} is unavailable`);
  return x;
}

export const decimalsOf = (amount: string) => amount.split(".")[1]?.length ?? 0;

/** Snapshot that never throws: a venue that cannot report is listed with its error, so gate 4 fails closed. */
export async function safeSnapshot(ctx: VenueContext, read: () => Promise<Omit<VenueSnapshot, "venue" | "env" | "label">>): Promise<VenueSnapshot> {
  const base = { venue: ctx.id, env: ctx.env, label: ctx.label };
  try {
    return { ...base, ...(await read()) };
  } catch (e) {
    return { ...base, positions: [], error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}
