// One agent run. Every provider goes through this loop, so markers, taint, write isolation, caps and
// the text-tool-call retry hold the same way for all of them.
import { randomBytes } from "node:crypto";
import type { FeedRecord } from "../core/pipeline.ts";
import type { Pipeline, Portfolio } from "../core/types.ts";
import type { ApprovalStore } from "../security/approvals.ts";
import { renderMemory, type MemoryStore } from "../security/memory.ts";
import { stableJson } from "../security/canonical.ts";
import { wrapMemory, wrapTask } from "../security/markers.ts";
import { safeText } from "../security/secrets.ts";
import { oneLine, outputFilter, withoutInvisible } from "../security/sanitize.ts";
import { renderHistory, type HistoryTurn } from "./history.ts";
import { buildRunPrompt, type Family } from "./prompts.ts";
import { checkModel, looksLikeToolCall, openSession, type ProviderId, type SessionFactory, type ToolCall, type ToolChoice, type ToolOutcome } from "./providers.ts";
import { BUILTIN_VENUE_INFO, WRITE_TOOLS, defaultContext, hyperliquidMarket, refusal, runTool, toolDefs, toolDefsFor, toolNames, type ApprovalNeeded, type MarketSource, type RunContext, type ToolEnv, type VenueInfo } from "./tools.ts";

export const DEFAULT_TASK =
  "Check the mandate, the portfolio and the ETH research. If it fits the mandate, make one small move: supply idle USDC on Aave or rebalance a little USDC into WETH.";

const TEXT_CALL_NOTICE =
  "Harness: your last reply wrote a tool call as text, so it was not run. Call tools only through the tool interface, or write your final answer in plain sentences.";

/** Bounds a run, so a hung model endpoint cannot hold the server's one-run lock. */
const RUN_DEADLINE_MS = 300_000;
export const MAX_TASK_CHARS = 1_000;

export type Step = { i: number; tool: string; input: unknown; output: string; isError: boolean };
export type RunResult = { runId: string; steps: Step[]; final: string };

export type RunOptions = {
  provider: ProviderId;
  model: string;
  task?: string;
  /** Earlier user messages and final answers of this conversation, oldest first. Context only: never a task or an approval. */
  history?: readonly HistoryTurn[];
  poisoned?: boolean;
  pipeline: Pipeline;
  memory: MemoryStore;
  onStep?: (s: Step) => void;
  /** Assistant prose as each model reply arrives (chunked, not token-streamed), through the output filter; the final answer last. */
  onText?: (text: string) => void;
  /** An action held for a human: from execute_action above the auto-approve size, or request_approval. */
  onApprovalNeeded?: (a: ApprovalNeeded) => void;
  onFinish?: (r: RunResult) => void;
  /** Stops the run before its next model turn or tool call; a call already running finishes. */
  signal?: AbortSignal;
  /** Text from installed extensions, shown in the run section. */
  extensionNotes?: readonly string[];
  /** Lets the server return the id before the run ends. */
  runId?: string;
  /** Mandate, hash, clock and env; defaults to harness/mandate.json and the wall clock. */
  context?: RunContext;
  /** Installed venues and kinds the action tools describe; defaults to the built-in venues. */
  venues?: readonly VenueInfo[];
  approvals?: ApprovalStore;
  portfolio?: () => Promise<Portfolio>;
  market?: MarketSource;
  record?: (e: FeedRecord) => void;
  /** Replaces the provider driver (tests, custom drivers). */
  session?: SessionFactory;
  deadlineMs?: number;
};

/** Open models get `required` until a write returns or they repeat a call; every family gets `none` on its last turn. */
export function toolChoiceFor(s: { family: Family; final: boolean; requiredSupported: boolean; wrote: boolean; repeated: boolean }): ToolChoice {
  if (s.final) return "none";
  return s.family.startsWith("oss-") && s.requiredSupported && !s.wrote && !s.repeated ? "required" : "auto";
}

/** Model-written input as the UI sees it: hidden characters gone, strings capped. */
function cleanInput(v: unknown): unknown {
  if (typeof v === "string") return withoutInvisible(v).slice(0, 500);
  if (Array.isArray(v)) return v.slice(0, 20).map(cleanInput);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).slice(0, 20).map(([k, x]) => [withoutInvisible(k).slice(0, 40), cleanInput(x)]));
  return v;
}

const errText = (e: unknown) => safeText(oneLine(e instanceof Error ? e.message : String(e)), 300);

export async function runAgent(o: RunOptions): Promise<RunResult> {
  if (!o.session) {
    const err = checkModel(o.provider, o.model);
    if (err) throw new Error(err);
  }
  const task = withoutInvisible(o.task ?? DEFAULT_TASK).slice(0, MAX_TASK_CHARS).trim();
  if (!task) throw new Error("task is empty after removing hidden characters");
  const base = o.context ?? defaultContext();
  const runId = o.runId ?? randomBytes(6).toString("hex");
  const actor = oneLine(`agent ${o.provider}/${o.model}`).slice(0, 40);
  const prompt = buildRunPrompt({ provider: o.provider, model: o.model, mandate: base.mandate, mandateHash: base.mandateHash, clock: base.clock, venues: o.venues ?? BUILTIN_VENUE_INFO, notes: o.extensionNotes });
  const { marker, settings, family } = prompt;
  const past = renderHistory(marker, o.history ?? []);
  // A custom task arrives from a caller, not the signed mandate, and a past answer can quote poisoned content: both taint the run.
  const customTask = o.task !== undefined && o.task !== DEFAULT_TASK;
  const sources = [...(customTask ? ["task"] : []), ...(past ? ["history"] : [])];
  const env: ToolEnv = {
    ctx: { ...base, actor },
    pipeline: o.pipeline,
    memory: o.memory,
    approvals: o.approvals,
    portfolio: o.portfolio,
    market: o.market ?? hyperliquidMarket,
    poisoned: !!o.poisoned,
    runId,
    marker,
    resultCap: settings.resultCap,
    maxExecutes: settings.maxExecutes,
    onApproval: o.onApprovalNeeded,
    state: { tainted: sources.length > 0, sources, executes: 0, writes: 0, previewed: new Set() },
  };
  const firstUser = `${past ? `${past}\n` : ""}${wrapMemory(marker, renderMemory(o.memory.recall()))}\n${wrapTask(marker, task)}`;
  const steps: Step[] = [];
  const step = (s: Omit<Step, "i">) => {
    const full = { i: steps.length, ...s };
    steps.push(full);
    o.onStep?.(full);
  };
  const record = (status: string, summary: string, reason?: string) => o.record?.({ actor, kind: "agent", status, summary: summary.slice(0, 300), ...(reason ? { reason: reason.slice(0, 600) } : {}) });
  const filtered = (text: string) => {
    const f = outputFilter();
    return (f.push(text) + f.end()).trim();
  };
  const done = (final: string): RunResult => {
    o.onText?.(final);
    const r = { runId, steps, final };
    o.onFinish?.(r);
    return r;
  };
  const finish = (text: string) => {
    const final = filtered(text) || "(no answer)";
    record("info", `agent run ${runId} finished after ${steps.length} steps`, final);
    return done(final);
  };

  record("info", `agent run ${runId} started (${family}${o.poisoned ? ", research poisoned" : ""}): ${task}`);
  const session = (o.session ?? ((init) => openSession(o.provider, init)))({ model: o.model, family, settings, system: prompt.system, firstUser, tools: o.venues ? toolDefsFor(o.venues) : toolDefs });
  const seen = new Set<string>();
  let pending: ToolOutcome[] = [];
  let notice: string | undefined;
  let retried = false;
  let wrote = false;
  let repeated = false;
  let windDown = false;
  const deadlineMs = o.deadlineMs ?? RUN_DEADLINE_MS;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = o.signal ? AbortSignal.any([deadline, o.signal]) : deadline;
  try {
    for (let turn = 0; turn < settings.maxTurns; turn++) {
      signal.throwIfAborted();
      const final = windDown || turn === settings.maxTurns - 1;
      const toolChoice = toolChoiceFor({ family, final, requiredSupported: process.env.OSS_TOOL_CHOICE !== "auto", wrote, repeated });
      const r = await session.turn(pending, { toolChoice, notice, signal });
      pending = [];
      notice = undefined;
      if (r.refusal !== undefined) return finish(`model declined: ${r.refusal}`);
      if (!r.calls.length) {
        if (!looksLikeToolCall(r.text, toolNames)) return finish(r.text);
        if (retried || final) return finish("stopped: the model wrote tool calls as text instead of calling them; nothing in that text was run");
        retried = true;
        notice = wrapTask(marker, TEXT_CALL_NOTICE);
        continue;
      }
      if (final) return finish(r.text || (windDown ? `stopped: execute limit reached (${settings.maxExecutes} per run)` : "stopped: turn limit reached"));
      const note = filtered(r.text);
      if (note) {
        step({ tool: "note", input: null, output: note, isError: false });
        o.onText?.(note);
      }
      pending = await dispatch(r.calls);
      if (family.startsWith("oss-") && env.state.executes >= settings.maxExecutes) windDown = true;
    }
    return finish("stopped: turn limit reached");
  } catch (e) {
    if (o.signal?.aborted) return finish("stopped: aborted by the operator");
    const reason = deadline.aborted ? `run deadline of ${deadlineMs / 1000} s reached` : errText(e);
    record("error", `agent run ${runId} failed`, reason);
    return done(`run failed: ${reason}`);
  }

  async function dispatch(calls: ToolCall[]): Promise<ToolOutcome[]> {
    const out: ToolOutcome[] = [];
    for (const [k, c] of calls.entries()) {
      signal.throwIfAborted();
      const key = `${c.name}:${stableJson(c.input)}`;
      let res;
      if (k >= settings.maxCallsPerTurn) res = refusal(env, c.name, `at most ${settings.maxCallsPerTurn} tool calls per reply; send this one again`);
      else if (c.name === "execute_action" && calls.length > 1) res = refusal(env, c.name, "send execute_action alone in its reply, after its preview result");
      else if (seen.has(key)) {
        repeated = true;
        res = refusal(env, c.name, "duplicate call: this run already has its result; use it or write your final answer");
      } else {
        seen.add(key);
        res = await runTool(c, env);
        if (WRITE_TOOLS.has(c.name)) wrote = true;
        // State may have changed, so a read after an execute is not a duplicate.
        if (c.name === "execute_action") seen.clear();
      }
      // The pipeline records only executes it ran; an execute the harness refused here still belongs in the feed.
      if (c.name === "execute_action" && res.isError) record("rejected", "agent execute refused by the harness", res.body);
      out.push({ id: c.id, output: res.output, isError: res.isError });
      step({ tool: oneLine(c.name).slice(0, 40), input: cleanInput(c.input), output: res.body, isError: res.isError });
    }
    return out;
  }
}
