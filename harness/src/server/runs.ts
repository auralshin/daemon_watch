// What the server keeps in memory between requests: agent runs, backtests, paper sessions, and watch mode.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { checkModel, type ProviderId } from "../agent/providers.ts";
import { runAgent, type RunOptions, type Step } from "../agent/run.ts";
import { wallClock, type Pipeline } from "../core/types.ts";
import type { NotifyEvent } from "../notify/notify.ts";
import type { PaperHandle, RunResult } from "../sim/types.ts";
import { WATCH_RUN_MS, hyperliquidMarket } from "../watch/market.ts";
import { createWatcher, type Watcher } from "../watch/watch.ts";
import { config } from "./config.ts";
import { record } from "./feed.ts";
import { HttpError, publicError } from "./http.ts";

type AgentRun = { runId: string; steps: Step[]; final?: string; error?: string; running: boolean };
type RunsDeps = Required<Pick<RunOptions, "memory" | "approvals" | "context" | "portfolio" | "venues">> & {
  /** The operator's pipeline: watch mode runs through it. */
  pipeline: Pipeline;
  notify?: (event: NotifyEvent) => Promise<unknown>;
  broadcast: (event: string, data: unknown) => void;
};

export function createRuns(deps: RunsDeps) {
  const agentRuns = new Map<string, AgentRun>();
  let agentRunning = false;
  const simRuns = new Map<string, { result?: RunResult; error?: string }>();
  const paper = new Map<string, PaperHandle>();
  const keepLast = <V>(map: Map<string, V>, n: number) => {
    while (map.size > n) map.delete(map.keys().next().value!);
  };

  /** One run at a time, from the web or from watch mode: each bills the operator's model key. */
  function startRun(b: { provider: ProviderId; model: string; task?: string; poisoned?: boolean }, pipe: Pipeline, signal?: AbortSignal) {
    if (agentRunning) throw new HttpError(429, "an agent run is already in progress, try again shortly");
    const run: AgentRun = { runId: randomBytes(6).toString("hex"), steps: [], running: true };
    agentRuns.set(run.runId, run);
    keepLast(agentRuns, 50);
    agentRunning = true;
    const done = runAgent({
      ...b, pipeline: pipe, memory: deps.memory, approvals: deps.approvals, record, context: deps.context, runId: run.runId, portfolio: deps.portfolio, venues: deps.venues, extensionNotes: config.plugins.set.prompts, signal,
      onStep: (s) => {
        run.steps.push(s);
        deps.broadcast("agent", { runId: run.runId, ...s });
      },
    })
      .then((r) => void (run.final = r.final), (e: unknown) => void (run.error = publicError(e)))
      .finally(() => {
        run.running = false;
        agentRunning = false;
        deps.broadcast("agent-done", { runId: run.runId, final: run.final ?? "", ...(run.error ? { error: run.error } : {}) });
      });
    return { runId: run.runId, done };
  }

  // Watch mode: code checks the triggers; the agent runs only when one fires, inside the daily budget.
  const watcher: Watcher | undefined = config.watch && config.dataDir
    ? createWatcher({
        ...config.watch,
        snapshot: deps.portfolio,
        market: hyperliquidMarket(config.hl.mode === "live" ? config.hl.network : "mainnet"),
        clock: wallClock,
        dataDir: join(config.dataDir, "watch-serve"),
        notify: deps.notify,
        runTask: async (t) => {
          const err = checkModel(config.agent.provider, config.agent.model);
          if (err) throw new Error(err);
          await startRun({ ...config.agent, task: t.text }, watcher!.guard(deps.pipeline), AbortSignal.timeout(WATCH_RUN_MS)).done;
        },
      })
    : undefined;

  return { agentRuns, simRuns, paper, keepLast, startRun, busy: () => agentRunning, watcher };
}
