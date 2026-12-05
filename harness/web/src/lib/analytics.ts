// Trade analytics from GET /api/analytics: which gate stopped how many actions per venue, and how far reconciled
// fills drifted from the gate-6 simulation.
import type { Analytics, VenueId } from "../api/types.ts";

export type GateCol = { n: number; name: string };
export type RejectionRow = { venue: VenueId; counts: Record<number, number>; total: number };
export type RejectionMatrix = { gates: GateCol[]; rows: RejectionRow[]; byGate: Record<number, number>; total: number; max: number };

/** Venues by most rejections; gates in pipeline order, only those that stopped something. */
export function rejectionMatrix(a: Pick<Analytics, "rejections">): RejectionMatrix {
  const gates = new Map<number, string>();
  const rows = new Map<VenueId, RejectionRow>();
  const byGate: Record<number, number> = {};
  let total = 0;
  let max = 0;
  for (const r of a.rejections) {
    if (!gates.get(r.gate)) gates.set(r.gate, r.name);
    const row = rows.get(r.venue) ?? { venue: r.venue, counts: {}, total: 0 };
    row.counts[r.gate] = (row.counts[r.gate] ?? 0) + r.count;
    row.total += r.count;
    rows.set(r.venue, row);
    byGate[r.gate] = (byGate[r.gate] ?? 0) + r.count;
    total += r.count;
    max = Math.max(max, row.counts[r.gate]);
  }
  return {
    gates: [...gates].map(([n, name]) => ({ n, name })).sort((x, y) => x.n - y.n),
    rows: [...rows.values()].sort((x, y) => y.total - x.total || x.venue.localeCompare(y.venue)),
    byGate,
    total,
    max,
  };
}

export type DriftRow = { venue: VenueId; fills: number; meanBps: number; worstBps: number; lastAt: number };

/** Per venue: mean and worst (most negative) drift; negative means the fill was worse than simulated. */
export function driftByVenue(a: Pick<Analytics, "fills">): DriftRow[] {
  const acc = new Map<VenueId, { fills: number; sum: number; worst: number; lastAt: number }>();
  for (const f of a.fills) {
    const v = acc.get(f.venue) ?? { fills: 0, sum: 0, worst: Infinity, lastAt: 0 };
    acc.set(f.venue, { fills: v.fills + 1, sum: v.sum + f.driftBps, worst: Math.min(v.worst, f.driftBps), lastAt: Math.max(v.lastAt, f.at) });
  }
  return [...acc].map(([venue, v]) => ({ venue, fills: v.fills, meanBps: v.sum / v.fills, worstBps: v.worst, lastAt: v.lastAt })).sort((x, y) => y.fills - x.fills || x.venue.localeCompare(y.venue));
}

/** Tone for a drift in bps: worse than the venue's slippage cap is down, any adverse drift warn. */
export function driftTone(bps: number, capBps?: number): "down" | "warn" | "guard" {
  if (capBps !== undefined && bps < -capBps) return "down";
  return bps < 0 ? "warn" : "guard";
}
