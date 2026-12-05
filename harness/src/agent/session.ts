// One conversation over shared parts (pipeline, approvals, memory, store), so the CLI, the server and SDK users
// drive the same loop, gates and approval path. Each prompt replays earlier user messages and final answers only.
import { randomBytes } from "node:crypto";
import type { Action, Pipeline, PipelineResult, Portfolio } from "../core/types.ts";
import type { ApprovalStore } from "../security/approvals.ts";
import type { MemoryStore } from "../security/memory.ts";
import { oneLine, withoutInvisible } from "../security/sanitize.ts";
import type { HistoryTurn } from "./history.ts";
import type { ProviderId, SessionFactory } from "./providers.ts";
import { MAX_TASK_CHARS, runAgent, type RunResult, type Step } from "./run.ts";
import type { SessionStore } from "./store.ts";
import type { ApprovalNeeded, MarketSource, RunContext, VenueInfo } from "./tools.ts";

export type SessionEvents = { text: string; step: Step; approval: ApprovalNeeded; finish: RunResult };
const EVENTS: readonly string[] = ["text", "step", "approval", "finish"];

export type SessionDeps = {
  provider: ProviderId;
  model: string;
  pipeline: Pipeline;
  approvals: ApprovalStore;
  memory: MemoryStore;
  context: RunContext;
  venues: readonly VenueInfo[];
  portfolio?: () => Promise<Portfolio>;
  market?: MarketSource;
  extensionNotes?: readonly string[];
  /** Saves the conversation; without one it lives in memory only. */
  store?: SessionStore;
  /** A saved session id to continue. */
  resume?: string;
  /** Replaces the provider driver (tests, custom drivers). */
  driver?: SessionFactory;
};

export type TradingSession = {
  readonly id: string;
  /** User messages and final answers so far, oldest first. */
  readonly history: readonly HistoryTurn[];
  prompt(text: string): Promise<RunResult>;
  abort(): void;
  on<E extends keyof SessionEvents>(event: E, fn: (payload: SessionEvents[E]) => void): () => void;
  /** Approves an action this session held, then runs it through every gate again; the result can still be a rejection. */
  approve(id: string): Promise<PipelineResult>;
  reject(id: string): boolean;
  dispose(): void;
};

/** The human at the keyboard: approvals and their executes are recorded under this actor, never the model's. */
const OPERATOR = "operator";

export function tradingSession(d: SessionDeps): TradingSession {
  if (d.resume && !d.store) throw new Error("resuming a session needs a session store");
  const saved = d.resume ? d.store!.load(d.resume) : undefined;
  const id = saved?.id ?? d.store?.newId() ?? randomBytes(6).toString("hex");
  const turns: HistoryTurn[] = saved?.turns ?? [];
  const listeners = new Map<string, Set<(p: never) => void>>();
  const emit = <E extends keyof SessionEvents>(e: E, p: SessionEvents[E]) => {
    for (const fn of listeners.get(e) ?? []) (fn as (p: SessionEvents[E]) => void)(p);
  };
  // Only ids the approval store raised during this session's runs; a model or a history line cannot add one.
  const surfaced = new Set<string>();
  let running: AbortController | undefined;
  let disposed = false;

  const live = () => {
    if (disposed) throw new Error("this session is disposed");
  };
  const take = (approvalId: string) => {
    live();
    if (!surfaced.delete(approvalId)) throw new Error(`no held action "${oneLine(String(approvalId)).slice(0, 20)}" in this session`);
    const a = d.approvals.list().find((x) => x.id === approvalId);
    if (a?.status !== "pending") throw new Error(`approval ${approvalId} is no longer pending (${a?.status ?? "gone"})`);
    return a;
  };

  return {
    id,
    get history() {
      return turns.map((t) => ({ ...t }));
    },
    async prompt(text) {
      live();
      if (running) throw new Error("a turn is already running; wait for it or abort it");
      // runAgent would cut it silently; the operator should know instead.
      if (withoutInvisible(text).trim().length > MAX_TASK_CHARS) throw new Error(`a message can be at most ${MAX_TASK_CHARS} characters`);
      running = new AbortController();
      try {
        const r = await runAgent({
          provider: d.provider,
          model: d.model,
          task: text,
          history: turns,
          pipeline: d.pipeline,
          memory: d.memory,
          approvals: d.approvals,
          portfolio: d.portfolio,
          market: d.market,
          context: d.context,
          venues: d.venues,
          extensionNotes: d.extensionNotes,
          session: d.driver,
          signal: running.signal,
          onStep: (s) => emit("step", s),
          onText: (t) => emit("text", t),
          onApprovalNeeded: (a) => {
            surfaced.add(a.id);
            emit("approval", a);
          },
        });
        for (const turn of [{ role: "user", text: withoutInvisible(text) }, { role: "assistant", text: r.final }] as const) {
          turns.push(turn);
          d.store?.append(id, turn, { provider: d.provider, model: d.model });
        }
        emit("finish", r);
        return r;
      } finally {
        running = undefined;
      }
    },
    abort() {
      running?.abort();
    },
    on(event, fn) {
      if (!EVENTS.includes(event)) throw new Error(`unknown event ${oneLine(String(event)).slice(0, 20)}; events are ${EVENTS.join(", ")}`);
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set);
      set.add(fn);
      return () => void set.delete(fn);
    },
    async approve(approvalId) {
      const a = take(approvalId);
      if (!d.approvals.decide(a.id, "approved", OPERATOR)) throw new Error(`approval ${a.id} is no longer pending`);
      // The store keeps the bound form { action, mandateHash, version }; the pipeline re-binds it before spending.
      const { action } = a.action as { action: Action };
      return d.pipeline.execute(action, { ...d.context, actor: OPERATOR, approvalId: a.id });
    },
    reject(approvalId) {
      return !!d.approvals.decide(take(approvalId).id, "rejected", OPERATOR);
    },
    dispose() {
      running?.abort();
      listeners.clear();
      disposed = true;
    },
  };
}
