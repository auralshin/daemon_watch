import { useState } from "react";
import type { Gate, PipelineStatus } from "../api/types.ts";
import { fmtHash, nearestWords, splitHashes, tidyAmounts } from "../lib/format.ts";
import { Button } from "./basics.tsx";
import { GATE_NAMES, gateLabel } from "./gates.ts";
import { Icon } from "./icons.tsx";

export { GATE_NAMES, gateLabel };
export type GateState = "idle" | "running" | "pass" | "fail" | "held" | "skipped" | "exec-only" | "dry-run";
export type RailStatus = PipelineStatus | "running" | "idle";

/**
 * One state per gate 1-8. The pipeline can emit two entries for gate 4 (risk, then approval),
 * so gates are grouped by number, never keyed by it. A held approval is not a failure.
 */
export function gateStates(gates: readonly Gate[] | undefined, status: RailStatus = "idle", mode: "preview" | "execute" = "preview"): { n: number; name: string; state: GateState; entries: Gate[] }[] {
  const list = gates ?? [];
  const firstFail = list.find((g) => !g.pass)?.n;
  return GATE_NAMES.map((name, i) => {
    const n = i + 1;
    const entries = list.filter((g) => g.n === n);
    let state: GateState;
    const failed = entries.find((g) => !g.pass);
    if (failed) state = failed.name === "approval" && status === "needs-approval" ? "held" : "fail";
    else if (entries.length) state = "pass";
    else if (status === "running") state = "running";
    else if (firstFail !== undefined && n > firstFail) state = "skipped";
    else if (status === "needs-approval" && n > 4) state = "skipped";
    else if (n >= 7 && status === "dry-run") state = "dry-run";
    else if (n >= 7 && (mode === "preview" || status === "previewed")) state = "exec-only";
    else state = "idle";
    return { n, name: entries[0]?.name === "approval" ? "risk" : (entries[0]?.name ?? name), state, entries };
  });
}

type Row = ReturnType<typeof gateStates>[number];
const STATE_TEXT: Record<GateState, string> = { idle: "", running: "Checking…", pass: "Passed", fail: "Blocked", held: "Needs approval", skipped: "Not run", "exec-only": "Runs on execute", "dry-run": "Dry run: not sent" };
const GLYPH: Partial<Record<GateState, "check" | "x" | "pause">> = { pass: "check", fail: "x", held: "pause" };
const detailOf = (s: Row): string => (s.entries.find((g) => !g.pass) ?? s.entries.at(-1))?.detail || STATE_TEXT[s.state];
/** A detail as shown: amounts tidied, long 0x values shortened in mono. The full text stays in the titles. */
const shown = (detail: string) =>
  splitHashes(tidyAmounts(detail)).map((p, i) =>
    typeof p === "string" ? (
      p
    ) : (
      <span key={i} className="mono" title={p.hash}>
        {fmtHash(p.hash)}
      </span>
    ),
  );

/** The result in words: "Passes all checks", "Blocked at Risk", "Needs approval". */
export function checksVerdict(gates: readonly Gate[] | undefined, status: RailStatus = "idle", mode: "preview" | "execute" = "preview"): { text: string; tone: "pass" | "fail" | "held" | "idle" } {
  const states = gateStates(gates, status, mode);
  const held = states.find((s) => s.state === "held");
  const fail = states.find((s) => s.state === "fail");
  if (fail) return { text: `Blocked at ${gateLabel(fail.n)}`, tone: "fail" };
  if (held) return { text: "Needs approval", tone: "held" };
  if (status === "running") return { text: "Checking…", tone: "idle" };
  if (status === "executed") return { text: "Executed", tone: "pass" };
  if (status === "dry-run") return { text: "Dry run passed, nothing sent", tone: "pass" };
  if (status === "previewed" || states.some((s) => s.state === "pass")) return { text: "Passes all checks", tone: "pass" };
  return { text: "", tone: "idle" };
}

export type GateRailProps = {
  gates?: readonly Gate[];
  status?: RailStatus;
  /** "preview": Submit and Reconcile show "Runs on execute" (a preview stops after Simulate). */
  mode?: "preview" | "execute";
  /** PipelineResult.nearest: the closest value that would pass. */
  nearest?: string;
  /** Shows an "Apply" button that hands the suggestion back to the ticket. */
  onApplyNearest?: (nearest: string) => void;
  /** Eight small squares instead of the list (rows in tables and feeds). */
  compact?: boolean;
  /** Hide the verdict line when the caller already says it. */
  verdict?: boolean;
};

/** The eight checks as a list: mark, name, one-line detail. The first failing row is open with its reason and the nearest allowed value. */
export function GateRail({ gates, status = "idle", mode = "preview", nearest, onApplyNearest, compact, verdict = true }: GateRailProps) {
  const [picked, setPicked] = useState<number | null>(null);
  if (compact) return <GateDots gates={gates} status={status} />;
  const states = gateStates(gates, status, mode);
  const blocking = states.find((s) => s.state === "fail" || s.state === "held");
  const v = checksVerdict(gates, status, mode);
  return (
    <div className="checks" data-status={status}>
      {verdict && v.text && (
        <div className="checks-verdict" data-tone={v.tone}>
          {v.text}
        </div>
      )}
      <ol className="checks-list">
        {states.map((s) => {
          const open = picked === s.n || (picked === null && blocking?.n === s.n);
          const detail = detailOf(s);
          return (
            <li key={s.n}>
              <button type="button" className="check" data-state={s.state} data-open={open || undefined} aria-expanded={open} onClick={() => setPicked(open ? 0 : s.n)} title={open ? undefined : detail}>
                <span className="check-mark">{GLYPH[s.state] ? <Icon name={GLYPH[s.state]!} size={12} strokeWidth={2.4} /> : <Icon name="dot" size={12} strokeWidth={3} />}</span>
                <span className="check-name">{gateLabel(s.n)}</span>
                <span className="check-detail">{shown(detail)}</span>
              </button>
              {nearest && s === blocking && s.state === "fail" && (
                <div className="check-nearest">
                  <span title={nearest}>
                    Nearest allowed: <span className="num">{nearestWords(nearest)}</span>
                  </span>
                  {onApplyNearest && (
                    <Button size="sm" onClick={() => onApplyNearest(nearest)}>
                      Use this
                    </Button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Eight squares for tables and feeds: green passed, red blocked, amber held, grey not run. */
export function GateDots({ gates, status }: { gates?: readonly Gate[]; status?: RailStatus }) {
  const states = gateStates(gates, status ?? "idle", "execute");
  const word = (s: Row) => `${gateLabel(s.n)}: ${STATE_TEXT[s.state].toLowerCase() || "not run"}`;
  return (
    <span className="gatedots" role="img" aria-label={states.map(word).join(", ")}>
      {states.map((s) => (
        <span key={s.n} className="gatedot" data-state={s.state} title={`${word(s)}${s.entries.length ? ` · ${s.entries.map((g) => g.detail).join(" · ")}` : ""}`} />
      ))}
    </span>
  );
}
