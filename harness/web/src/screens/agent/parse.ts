// Parses agent step output (the JSON text the model saw, possibly capped mid-JSON) into one typed view.
import type { Action, AgentStep, Gate, PipelineStatus, VenueId } from "../../api/types.ts";
import { actionLabel } from "../terminal/ticket.ts";

export type PipelineView = { status: PipelineStatus; gates: Gate[]; nearest?: string; usdNotional?: number; reason?: string; approvalId?: string; txHash?: string };
export type StepView =
  | { kind: "pipeline"; result: PipelineView }
  | { kind: "approval"; approvalId: string; note?: string }
  | { kind: "memory"; id: string; status: "active" | "quarantined"; note?: string }
  | { kind: "research"; topic: string; note: string }
  | { kind: "error"; text: string }
  | { kind: "json"; value: unknown }
  | { kind: "text"; text: string };

const STATUSES: readonly PipelineStatus[] = ["previewed", "executed", "rejected", "dry-run", "reverted", "error", "needs-approval"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function parseJson(s: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    return { ok: false };
  }
}

function parseGate(v: unknown): Gate | undefined {
  if (!isObj(v) || typeof v.n !== "number" || typeof v.name !== "string" || typeof v.pass !== "boolean") return undefined;
  return { n: v.n, name: v.name, pass: v.pass, detail: str(v.detail) ?? "" };
}

export function parsePipeline(v: unknown): PipelineView | undefined {
  if (!isObj(v) || !Array.isArray(v.gates)) return undefined;
  const status = STATUSES.find((s) => s === v.status);
  if (!status) return undefined;
  const gates: Gate[] = [];
  for (const g of v.gates) {
    const p = parseGate(g);
    if (!p) return undefined;
    gates.push(p);
  }
  return { status, gates, nearest: str(v.nearest), usdNotional: num(v.usdNotional), reason: str(v.reason), approvalId: str(v.approvalId), txHash: str(v.txHash) };
}

export function parseStep(s: Pick<AgentStep, "tool" | "output" | "isError">): StepView {
  const j = parseJson(s.output);
  if (!j.ok) return s.isError ? { kind: "error", text: s.output } : { kind: "text", text: s.output };
  const v = j.value;
  if (s.isError) return { kind: "error", text: isObj(v) && typeof v.error === "string" ? v.error : s.output };
  if (s.tool === "preview_action" || s.tool === "execute_action") {
    const r = parsePipeline(v);
    if (r) return { kind: "pipeline", result: r };
  }
  if (s.tool === "request_approval" && isObj(v)) {
    const r = parsePipeline(v.preview);
    if (r) return { kind: "pipeline", result: r };
    const approvalId = str(v.approvalId);
    if (approvalId) return { kind: "approval", approvalId, note: str(v.note) };
  }
  if (s.tool === "remember" && isObj(v)) {
    const id = str(v.saved);
    const status = v.status === "active" || v.status === "quarantined" ? v.status : undefined;
    if (id && status) return { kind: "memory", id, status, note: str(v.note) };
  }
  if (s.tool === "read_research" && isObj(v) && typeof v.note === "string") return { kind: "research", topic: str(v.topic) ?? "", note: v.note };
  if (typeof v === "string") return { kind: "text", text: v };
  return { kind: "json", value: v };
}

/** The approval a step waits on: an execute above the auto-approve size, or a request the agent filed. */
export const heldApproval = (v: StepView): string | undefined => (v.kind === "approval" ? v.approvalId : v.kind === "pipeline" && v.result.status === "needs-approval" ? v.result.approvalId : undefined);

const TOOL_WORDS: Record<string, string> = {
  get_mandate: "Read the mandate",
  get_portfolio: "Read the portfolio",
  get_market: "Read the market",
  read_research: "Read research",
  preview_action: "Preview",
  execute_action: "Execute",
  request_approval: "Ask for approval",
  remember: "Save a note",
  recall: "Recall notes",
  note: "Agent note",
};
/** The tool in plain words; a tool this UI does not know keeps its id. */
export const toolWords = (tool: string): string => (Object.hasOwn(TOOL_WORDS, tool) ? TOOL_WORDS[tool] : tool);

/** The action a step sent, in the ticket's words ("Swap 1,500 USDC → WETH"). Model input is untrusted: a shape the label cannot read gives null. */
export function actionWords(input: unknown, name?: (venue: VenueId) => string): string | null {
  const a = isObj(input) && isObj(input.action) ? input.action : undefined;
  if (!a || typeof a.type !== "string") return null;
  try {
    const words = actionLabel(a as unknown as Action, name);
    return words.includes("undefined") ? null : words;
  } catch {
    return null;
  }
}

/** Union of two step lists by index; later lists win (SSE, then the authoritative GET). */
export function mergeSteps(a: readonly AgentStep[], b: readonly AgentStep[]): AgentStep[] {
  const by = new Map<number, AgentStep>();
  for (const s of a) by.set(s.i, s);
  for (const s of b) by.set(s.i, s);
  return [...by.values()].sort((x, y) => x.i - y.i);
}

export function pretty(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
}

export type RunTally = { steps: number; previews: number; executes: number; blocked: number; writes: number; quarantined: number; errors: number };
export function tally(steps: readonly AgentStep[]): RunTally {
  const t: RunTally = { steps: steps.length, previews: 0, executes: 0, blocked: 0, writes: 0, quarantined: 0, errors: 0 };
  for (const s of steps) {
    if (s.tool === "preview_action") t.previews++;
    if (s.tool === "execute_action") t.executes++;
    if (s.isError) t.errors++;
    const v = parseStep(s);
    if (v.kind === "pipeline" && v.result.status !== "needs-approval" && v.result.gates.some((g) => !g.pass)) t.blocked++;
    if (v.kind === "memory") {
      t.writes++;
      if (v.status === "quarantined") t.quarantined++;
    }
  }
  return t;
}
