// What became of an action the pipeline held for a human, read from GET /api/approvals.
import type { Approval } from "../api/types.ts";

export type HeldStatus = "pending" | "approved" | "rejected" | "used" | "expired" | "unknown";
/** The parts of a feed record (or a pipeline result) that can name an approval. */
export type HeldRecord = { approvalId?: string; reason?: string; detail?: unknown };

// The store's ids are 12 hex digits, so "approval queue" never matches.
const ID = /\bapproval ([0-9a-f]{12})\b/;

/** The approval a held record waits on: `approvalId`, else "approval <id>" in the reason, else in the approval check's detail. */
export function approvalIdOf(r: HeldRecord): string | null {
  if (r.approvalId) return r.approvalId;
  const gates = r.detail && typeof r.detail === "object" ? (r.detail as { gates?: unknown }).gates : undefined;
  const texts = [r.reason, ...(Array.isArray(gates) ? gates.map((g) => (g as { detail?: unknown } | null)?.detail) : [])];
  for (const t of texts) {
    const m = typeof t === "string" ? ID.exec(t) : null;
    if (m) return m[1];
  }
  return null;
}

/** "unknown" until the list has loaded, and when the record names no approval or one the server no longer lists. */
export function heldStatus(r: HeldRecord, approvals: readonly Pick<Approval, "id" | "status" | "expiresAt" | "decidedBy">[] | null | undefined, now: number): HeldStatus {
  const id = approvalIdOf(r);
  const a = id ? approvals?.find((x) => x.id === id) : undefined;
  if (!a) return "unknown";
  // The server lists a timed-out pending approval as rejected by "timeout", and will not spend an approved one after its expiry.
  if (a.status === "rejected") return a.decidedBy === "timeout" ? "expired" : "rejected";
  if (a.status !== "used" && a.expiresAt <= now) return "expired";
  return a.status;
}
