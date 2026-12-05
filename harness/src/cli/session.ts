// One conversation for the CLI modes, over the agent's tradingSession (history, JSONL store, abort). The CLI wraps
// the pipeline it hands the session, so every mode sees each gate result and the human at the keyboard can decide
// a held action inline; the approved action then runs through every gate again with its approval id.
import { openSession, type Credentials, type ProviderId, type SessionFactory } from "../agent/providers.ts";
import { tradingSession, type TradingSession } from "../agent/session.ts";
import { sessionStore } from "../agent/store.ts";
import type { HistoryTurn } from "../agent/history.ts";
import type { ActorContext, Pipeline, PipelineResult } from "../core/types.ts";
import type { Host } from "../host/host.ts";

export type ToolEvent = { type: "tool"; name: string; input: unknown; output: string; isError: boolean; result?: PipelineResult };
export type SessionEvent =
  | { type: "start"; task: string }
  | { type: "text"; text: string }
  | ToolEvent
  | { type: "held"; approvalId: string; result: PipelineResult }
  | { type: "decided"; approvalId: string; approved: boolean }
  | { type: "final"; text: string };

/** Asked once per held action; resolves true only on an explicit yes from a human. */
export type Approver = (held: { approvalId: string; result: PipelineResult }) => Promise<boolean>;
export type SendOptions = { onEvent?: (e: SessionEvent) => void; approve?: Approver; signal?: AbortSignal };
export type TurnResult = { final: string; aborted: boolean; failed: boolean; held: string[] };

export interface ChatSession {
  readonly provider: ProviderId;
  readonly model: string;
  readonly id: string;
  readonly history: readonly HistoryTurn[];
  send(task: string, o?: SendOptions): Promise<TurnResult>;
  /** Keeps the conversation: the new model continues the same saved session. */
  switchModel(provider: ProviderId, model: string, creds?: Credentials): void;
  reset(): void;
  resume(id: string): void;
}

const ACTION_TOOLS = new Set(["preview_action", "execute_action", "request_approval"]);
export const ABORTED = "stopped: aborted by the operator";

/** Decides a pending approval as the operator; on approve, the bound action runs through every gate again. */
export async function decideAndRun(host: Host, id: string, approved: boolean, raw: unknown, ctx: ActorContext): Promise<PipelineResult | undefined> {
  if (!host.approvals.decide(id, approved ? "approved" : "rejected", "operator")) return undefined;
  return approved ? host.pipeline.execute(raw, { ...ctx, approvalId: id }) : undefined;
}

export function createChatSession(host: Host, init: { provider: ProviderId; model: string; creds?: Credentials; factory?: SessionFactory; resume?: string }): ChatSession {
  const store = sessionStore(host.paths.sessions);
  let provider = init.provider;
  let model = init.model;
  let creds = init.creds ?? {};
  let turn: { emit: (e: SessionEvent) => void; approve?: Approver; held: Set<string>; last?: PipelineResult } | undefined;
  const see = (r: PipelineResult) => (turn && (turn.last = r), r);

  const pipeline: Pipeline = {
    preview: async (raw, ctx) => see(await host.pipeline.preview(raw, ctx)),
    async execute(raw, ctx) {
      const r = see(await host.pipeline.execute(raw, ctx));
      const t = turn;
      if (!t || r.status !== "needs-approval" || !r.approvalId) return r;
      const id = r.approvalId;
      t.held.add(id);
      t.emit({ type: "held", approvalId: id, result: r });
      if (!t.approve) return r;
      const yes = await t.approve({ approvalId: id, result: r }).catch(() => false);
      t.held.delete(id);
      t.emit({ type: "decided", approvalId: id, approved: yes });
      const next = await decideAndRun(host, id, yes, raw, ctx);
      return see(next ?? { ...r, status: "rejected", reason: "rejected by the human at the keyboard" });
    },
  };

  const open = (resume?: string): TradingSession =>
    tradingSession({
      provider, model, pipeline, approvals: host.approvals, memory: host.memory, context: host.context, venues: host.venues,
      portfolio: host.portfolio.get, extensionNotes: host.set.prompts, store, resume,
      driver: init.factory ?? ((i) => openSession(provider, i, creds)),
    });
  let ts = open(init.resume);

  return {
    get provider() {
      return provider;
    },
    get model() {
      return model;
    },
    get id() {
      return ts.id;
    },
    get history() {
      return ts.history;
    },
    async send(task, o = {}) {
      const emit = o.onEvent ?? (() => {});
      const t = { emit, approve: o.approve, held: new Set<string>(), last: undefined as PipelineResult | undefined };
      // Hold each text chunk until the next event: the last one is the final answer, emitted once as "final".
      let pending: string | undefined;
      const flush = () => {
        if (pending !== undefined) emit({ type: "text", text: pending });
        pending = undefined;
      };
      t.emit = (e) => (flush(), emit(e));
      const offs = [
        ts.on("text", (text) => (flush(), (pending = text))),
        ts.on("step", (st) => {
          if (st.tool === "note") return;
          const result = ACTION_TOOLS.has(st.tool) ? t.last : undefined;
          t.last = undefined;
          t.emit({ type: "tool", name: st.tool, input: st.input, output: st.output, isError: st.isError, result });
        }),
      ];
      const onAbort = () => ts.abort();
      o.signal?.addEventListener("abort", onAbort, { once: true });
      turn = t;
      emit({ type: "start", task });
      try {
        const r = o.signal?.aborted ? { final: ABORTED } : await ts.prompt(task);
        if (pending !== r.final) flush();
        emit({ type: "final", text: r.final });
        return { final: r.final, aborted: r.final === ABORTED, failed: r.final.startsWith("run failed:"), held: [...t.held] };
      } finally {
        turn = undefined;
        o.signal?.removeEventListener("abort", onAbort);
        for (const off of offs) off();
      }
    },
    switchModel(p, m, c) {
      provider = p;
      model = m;
      if (c) creds = c;
      const id = ts.history.length ? ts.id : undefined;
      ts.dispose();
      ts = open(id);
    },
    reset() {
      ts.dispose();
      ts = open();
    },
    resume(id) {
      const next = open(id);
      ts.dispose();
      ts = next;
    },
  };
}
