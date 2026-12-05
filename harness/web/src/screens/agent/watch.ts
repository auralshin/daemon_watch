// Watch mode view model: trigger state words and values as the watcher reports them (watch/watch.ts).
import type { TriggerStatus } from "../../api/types.ts";
import { fmtHf, fmtNum, fmtPct, fmtPx } from "../../lib/format.ts";

export type TriggerState = "error" | "firing" | "cooling" | "ok";

/** An error wins: missing data never reads as healthy. */
export function triggerState(t: Pick<TriggerStatus, "error" | "firing" | "cooldownUntil">, now: number): TriggerState {
  if (t.error !== null) return "error";
  if (t.firing) return "firing";
  return t.cooldownUntil !== null && t.cooldownUntil > now ? "cooling" : "ok";
}

/** Units per trigger kind: funding is an hourly fraction, drift a share of NAV, liquidation and drawdown percents. */
export function triggerValue(kind: string, v: number | null): string {
  if (v === null) return "—";
  switch (kind) {
    case "health": return fmtHf(v);
    case "funding": return `${fmtNum(v * 100, 4)}%/h`;
    case "drift": return fmtPct(v * 100, { dp: 1 });
    case "liquidation": case "drawdown": return fmtPct(v, { dp: 1 });
    case "price": return fmtPx(v);
    default: return fmtNum(v, 4);
  }
}

export const budgetLeft = (c: { used: number; limit: number }): number => Math.max(0, c.limit - c.used);
