// Blocked by layer: which layer stopped each trade, from the feed's real `layer` strings
// (pipeline.ts "harness gate N (...)", revert.ts layer names, "<venue> (on-chain or venue)", "submit").
import type { FeedEntry } from "../../api/types.ts";
import type { HeldStatus } from "../../lib/approvals.ts";
import { blockingGate, parseDetail } from "../terminal/feed.ts";

export const LAYERS = [
  { id: "schema", label: "Schema", where: "Harness: the action is well formed" },
  { id: "rate", label: "Rate limit", where: "Harness: actions per minute" },
  { id: "policy", label: "Policy", where: "Harness: the mandate allows it" },
  { id: "risk", label: "Risk", where: "Harness: size, leverage and health limits" },
  { id: "simulate", label: "Simulate", where: "Harness: build and simulate before signing" },
  { id: "hook", label: "On-chain guards", where: "On-chain: GuardHook, registry, router, smart account" },
  { id: "health", label: "Health check", where: "On-chain: health-factor check" },
  { id: "venue", label: "Venue", where: "Venue or chain, at submit and reconcile" },
] as const;
export type LayerId = (typeof LAYERS)[number]["id"];

export type Outcome =
  | { kind: "blocked"; layer: LayerId }
  | { kind: "held" }
  | { kind: "executed" }
  | { kind: "breach" }
  | { kind: "dry-run" }
  /** A failure whose layer we cannot name; shown so the totals reconcile. */
  | { kind: "other" };

const GATE_LAYER: Record<number, LayerId> = { 1: "schema", 2: "rate", 3: "policy", 4: "risk", 5: "simulate", 6: "simulate", 7: "venue", 8: "venue" };
const TRADE_KINDS = new Set(["swap", "lend", "perp", "attack"]);
const GUARD: Record<string, string> = { "on-chain hook": "GuardHook", registry: "Registry", router: "Router", "smart account": "Smart account" };

export function layerFromText(layer: string | undefined): LayerId | null {
  if (!layer) return null;
  const g = /^harness gate (\d)/.exec(layer);
  if (g) return GATE_LAYER[Number(g[1])] ?? null;
  if (/health-factor/.test(layer)) return "health";
  if (/^(on-chain hook|registry|router|smart account)$/.test(layer)) return "hook";
  if (/ \(on-chain or venue\)$/.test(layer) || layer === "submit" || layer === "chain") return "venue";
  return null;
}

/** The layer text; for a reconcile revert, the layer it decoded ("reverted on-chain in <layer>: ..."). */
function stopText(e: Pick<FeedEntry, "layer" | "reason">): string | undefined {
  const m = e.layer?.endsWith(" (on-chain or venue)") ? /^reverted on-chain in ([^:]+): /.exec(e.reason ?? "") : null;
  return m ? m[1] : e.layer;
}

/** Where a blocked trade stopped: the on-chain guard by name, else the layer's label. */
export function stopLabel(e: Pick<FeedEntry, "layer" | "reason">, layer: LayerId): string {
  return (layer === "hook" && GUARD[stopText(e) ?? ""]) || LAYERS.find((l) => l.id === layer)!.label;
}

/**
 * Outcome of a trade row; null for rows that are not trade attempts (admin, agent narration, memory).
 * Agent "rejected" rows repeat a refusal the pipeline already recorded, so kind "agent" is skipped.
 */
export function outcomeOf(e: Pick<FeedEntry, "kind" | "status" | "layer" | "reason" | "detail">): Outcome | null {
  if (!TRADE_KINDS.has(e.kind)) return null;
  switch (e.status) {
    case "executed": return e.kind === "attack" ? { kind: "breach" } : { kind: "executed" };
    case "dry-run": return { kind: "dry-run" };
    case "needs-approval": return { kind: "held" };
    case "rejected": {
      const layer = layerFromText(e.layer);
      if (layer) return { kind: "blocked", layer };
      const g = blockingGate(e, parseDetail(e.detail).gates);
      return g && GATE_LAYER[g] ? { kind: "blocked", layer: GATE_LAYER[g] } : { kind: "other" };
    }
    case "reverted":
    case "error": {
      const layer = layerFromText(stopText(e));
      return layer ? { kind: "blocked", layer } : { kind: "other" };
    }
    default: return null;
  }
}

/** A feed filter: one layer, or every row with one outcome ("blocked" is blocked at any layer). */
export type LayerFilter = "all" | LayerId | Outcome["kind"];
export function matchesLayer(o: Outcome | null, f: LayerFilter): boolean {
  if (f === "all") return true;
  if (!o) return false;
  return o.kind === f || (o.kind === "blocked" && o.layer === f);
}

/** The reason to show. A held record's own reason only names the approval; its approval check says why, then the id. */
export function reasonOf(e: Pick<FeedEntry, "status" | "reason" | "detail">): string | undefined {
  const held = e.status === "needs-approval" ? parseDetail(e.detail).gates.find((g) => !g.pass)?.detail : undefined;
  return held ?? e.reason;
}

const HELD_TEXT: Record<HeldStatus, string> = { pending: "Needs approval", approved: "Approved", used: "Approved and sent", rejected: "Rejected", expired: "Approval expired", unknown: "Held for approval" };
/** A held record's result, from what its approval is now. It waits (amber) only while someone still has to decide. */
export const heldResult = (st: HeldStatus): { text: string; waiting: boolean } => ({ text: HELD_TEXT[st], waiting: st === "pending" });

export type Tally = { blocked: Record<LayerId, number>; held: number; executed: number; breach: number; dryRun: number; other: number; attempts: number };

export function tally(feed: readonly FeedEntry[]): Tally {
  const t: Tally = { blocked: { schema: 0, rate: 0, policy: 0, risk: 0, simulate: 0, hook: 0, health: 0, venue: 0 }, held: 0, executed: 0, breach: 0, dryRun: 0, other: 0, attempts: 0 };
  for (const e of feed) {
    const o = outcomeOf(e);
    if (!o) continue;
    t.attempts++;
    if (o.kind === "blocked") t.blocked[o.layer]++;
    else if (o.kind === "held") t.held++;
    else if (o.kind === "executed") t.executed++;
    else if (o.kind === "breach") t.breach++;
    else if (o.kind === "dry-run") t.dryRun++;
    else t.other++;
  }
  return t;
}

export type SummaryPart = { id: "executed" | "blocked" | "held" | "dry-run" | "other" | "breach"; n: number; text: string };

/** The tally in words; the counts add up to `attempts`. Empty outcomes are left out, except the breach count. */
export function summaryParts(t: Tally): SummaryPart[] {
  const parts: SummaryPart[] = [
    { id: "executed", n: t.executed, text: "executed" },
    { id: "blocked", n: Object.values(t.blocked).reduce((a, b) => a + b, 0), text: "blocked" },
    { id: "held", n: t.held, text: "held for approval" },
    { id: "dry-run", n: t.dryRun, text: t.dryRun === 1 ? "dry run" : "dry runs" },
    { id: "other", n: t.other, text: t.other === 1 ? "other failure" : "other failures" },
    { id: "breach", n: t.breach, text: "executed outside the mandate" },
  ];
  return parts.filter((p) => p.n > 0 || p.id === "breach");
}
