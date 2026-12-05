// The interactive session: node:readline plus ANSI, no dependencies. Agent text and every tool call with its gate
// strip stream in as they happen; a held action asks "approve? [y/N]" inline; Escape stops the running turn.
import { join, relative } from "node:path";
import { emitKeypressEvents, createInterface, type Interface } from "node:readline";
import { providers, type Credentials, type ProviderId } from "../agent/providers.ts";
import { sessionStore } from "../agent/store.ts";
import { isExpired } from "../core/mandate.ts";
import type { PipelineResult } from "../core/types.ts";
import { createWatcher, type Watcher } from "../watch/watch.ts";
import { backtest, backtestConfig, backtestReport } from "./backtest.ts";
import { PROVIDERS, readConfig, writeConfig, type Paths, type ProviderName } from "../host/home.ts";
import { venueSettings, type Host } from "../host/host.ts";
import type { InitIo } from "./init.ts";
import { login, logout, providerArg } from "./keys.ts";
import { actionText, box, clip, colors, footer, portfolioLines, positionRows, short, table, termSafe, toolLines, usd } from "./render.ts";
import { createChatSession, decideAndRun, type ChatSession, type SessionEvent } from "./session.ts";
import { SLASH, routeSlash, type SlashName } from "./slash.ts";
import { WATCH_RUN_MS, hyperliquidMarket } from "../watch/market.ts";

export type TuiDeps = {
  host: Host;
  session: ChatSession;
  paths: Paths;
  color: boolean;
  version: string;
  io: InitIo;
  /** Credentials for a provider (flag > auth.json > env), or a message saying what is missing. */
  creds: (provider: ProviderName) => Credentials | string;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
};

const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const msg = (e: unknown) => termSafe(e instanceof Error ? e.message : String(e));

export async function runTui(d: TuiDeps): Promise<void> {
  const { host, session } = d;
  const input = d.input ?? process.stdin;
  const output = d.output ?? process.stdout;
  const c = colors(d.color);
  const tty = !!output.isTTY;
  const promptText = c.cyan("› ");
  let rl: Interface;
  let running: AbortController | undefined;
  let busy = false;
  let nav: number | undefined;
  let closing = false;
  let done!: () => void;
  const finished = new Promise<void>((r) => (done = r));

  // ---------- output ----------
  let spin: ReturnType<typeof setInterval> | undefined;
  let spinLabel = "";
  const clearSpin = () => spin && output.write("\r\x1b[2K");
  const out = (s = "") => {
    clearSpin();
    output.write(`${s}\n`);
  };
  const startSpin = (label: string) => {
    spinLabel = label;
    if (!tty || spin) return;
    let i = 0;
    spin = setInterval(() => output.write(`\r\x1b[2K  ${c.cyan(FRAMES[i++ % FRAMES.length])} ${c.gray(`${spinLabel} · esc to stop`)}`), 80);
  };
  const stopSpin = () => {
    clearSpin();
    clearInterval(spin);
    spin = undefined;
  };
  const cols = () => Math.min(output.columns || 80, 120);
  const rule = () => c.gray("─".repeat(Math.min(cols(), 100)));
  /** Tables, boxes and tool lines never wrap: each line is clipped to the terminal. */
  const fit = (s: string) => s.split("\n").map((l) => clip(l, cols())).join("\n");
  const panel = (title: string, lines: string[], color: Parameters<typeof box>[3] = "gray") => out(box(title, lines, c, color, cols()));

  const status = () => (isExpired(host.mandate, host.context.clock.now()) ? "expired" : "active");
  async function footerLine(): Promise<string> {
    const pf = await Promise.race([host.portfolio.get().catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, 1_500))]);
    if (pf) nav = pf.navUsd;
    return footer({ provider: session.provider, model: session.model, env: host.config.env, status: status(), mandateHash: host.mandateHash, nav, venues: host.venues.map((v) => v.id), paused: host.paused.value }, c);
  }
  async function prompt() {
    if (closing) return;
    out(rule());
    out(fit(` ${await footerLine()}`));
    rl.setPrompt(promptText);
    rl.prompt();
  }

  // ---------- a turn ----------
  function render(e: SessionEvent) {
    if (e.type === "start" || e.type === "held") return;
    if (e.type === "text") out(termSafe(e.text).split("\n").map((l) => `  ${l}`).join("\n"));
    else if (e.type === "tool") for (const l of toolLines(e, c)) out(fit(l));
    else if (e.type === "decided") out(e.approved ? c.green(`  approved by you; running it through every gate again`) : c.gray("  rejected; nothing was sent"));
    else if (e.type === "final") {
      out();
      out(termSafe(e.text).split("\n").map((l, i) => `${i ? "  " : `${c.magenta("◆")} `}${l}`).join("\n"));
    }
    if (running && e.type !== "final") startSpin("working");
  }

  /** Built from the pipeline's result and the approval store, never from model text. */
  function askApproval({ approvalId, result: r }: { approvalId: string; result: PipelineResult }): Promise<boolean> {
    stopSpin();
    out();
    panel("approval needed", [
      c.bold(actionText(r.action)),
      `notional ${usd(r.usdNotional)}   auto-approve below ${usd(host.mandate.portfolio.auto_approve_below_usd)}`,
      c.gray(`approval ${approvalId} · bound to this exact action · expires in 10 min`),
    ], "yellow");
    return new Promise((res) => {
      const signal = running?.signal;
      if (signal?.aborted) return res(false);
      signal?.addEventListener("abort", () => res(false), { once: true });
      rl.question(`  ${c.yellow("approve?")} [y/N] `, signal ? { signal } : {}, (a) => res(/^y(es)?$/i.test(a.trim())));
    });
  }

  async function turn(text: string) {
    running = new AbortController();
    rl.setPrompt("");
    startSpin("thinking");
    try {
      const r = await session.send(text, { signal: running.signal, onEvent: render, approve: askApproval });
      if (r.held.length) out(c.yellow(`  ${r.held.length} action${r.held.length > 1 ? "s" : ""} still held: /approvals`));
    } catch (e) {
      out(`${c.red("error")} ${msg(e)}`);
    } finally {
      running = undefined;
      stopSpin();
    }
  }

  // ---------- slash commands ----------
  // Closing hands the terminal to a raw-mode prompt; readline's own close listener must still run to detach it.
  let reopening = false;
  async function withRlClosed<T>(fn: () => Promise<T>): Promise<T> {
    reopening = true;
    rl.close();
    reopening = false;
    try {
      return await fn();
    } finally {
      openRl();
    }
  }

  function showResult(r: PipelineResult | undefined) {
    if (r) for (const l of toolLines({ name: "approval", isError: false, output: "", result: r }, c)) out(fit(l));
  }

  let watcher: Watcher | undefined;
  /** A watch run is its own conversation over the budget-guarded pipeline; held actions wait for /approvals. */
  function startWatch(cfg: NonNullable<Host["config"]["watch"]>): Watcher {
    const hl = venueSettings(host.config).hyperliquid as { network: "mainnet" | "testnet" };
    const w: Watcher = createWatcher({
      ...cfg,
      snapshot: host.portfolio.get,
      market: hyperliquidMarket(host.config.env === "live" ? hl.network : "mainnet"),
      clock: host.context.clock,
      // Its own budget file: `mandate watch` (the server) may run on this home at the same time.
      dataDir: join(d.paths.data, "watch-cli"),
      notify: host.notifier?.send,
      runTask: async (t) => {
        const creds = d.creds(session.provider);
        if (typeof creds === "string") throw new Error(creds);
        out(c.yellow(`  watch: ${t.triggers.map((x) => termSafe(x.detail)).join("; ")}; running the agent`));
        const s = createChatSession({ ...host, pipeline: w.guard(host.pipeline) }, { provider: session.provider, model: session.model, creds });
        const r = await s.send(t.text, { signal: AbortSignal.timeout(WATCH_RUN_MS) });
        out(`${c.magenta("◆")} ${c.gray("watch")} ${termSafe(r.final)}${r.held.length ? c.yellow(`  (${r.held.length} held: /approvals)`) : ""}`);
      },
    });
    return w;
  }

  const HANDLERS: Record<SlashName, (args: string[]) => Promise<void> | void> = {
    help: () => {
      out(fit(table(["command", "what"], Object.entries(SLASH).map(([k, v]) => [c.cyan(`/${k}`), v]), c)));
      out(c.gray("Esc stops a running turn · Ctrl-C twice quits · a unique prefix works: /pos"));
    },
    quit: () => rl.close(),
    model: (args) => {
      if (!args.length) {
        out(`current ${c.bold(`${session.provider}/${session.model}`)}`);
        for (const p of providers().providers) out(`  ${p.id.padEnd(10)} ${typeof d.creds(p.id) === "string" ? c.gray("no key") : c.green("key set")}  ${c.gray(p.models.join(", "))}`);
        out(c.gray("switch with /model provider/model, e.g. /model anthropic/claude-opus-5-5"));
        return;
      }
      const spec = args.join(" ");
      const [p, m] = spec.includes("/") && (PROVIDERS as readonly string[]).includes(spec.split("/")[0]) ? [spec.split("/")[0], spec.slice(spec.indexOf("/") + 1)] : [session.provider, spec];
      const provider = p as ProviderId;
      const creds = d.creds(provider);
      if (typeof creds === "string") return out(c.red(creds));
      session.switchModel(provider, m, creds);
      writeConfig(d.paths, { ...readConfig(d.paths), provider, model: m });
      out(`model ${c.bold(`${provider}/${m}`)} (saved as default; this conversation continues)`);
    },
    login: async (args) => {
      const provider = providerArg(args[0]);
      const lines = await withRlClosed(() => login(d.paths, provider, { io: d.io }));
      for (const l of lines) out(c.green(`  ${l}`));
      const creds = d.creds(session.provider);
      if (typeof creds !== "string") session.switchModel(session.provider, session.model, creds);
    },
    logout: (args) => out(logout(d.paths, providerArg(args[0]))),
    venues: () => {
      const rows = host.set.venues.map((v) => {
        const a = host.adapters[v.id];
        return [v.id, v.kind, termSafe(a?.label ?? v.label), a?.env ?? c.gray("off"), host.config.enabled.includes(v.id) ? c.green("on") : c.gray("off"), Object.hasOwn(host.mandate.venues, v.id) && host.mandate.venues[v.id] ? c.green("yes") : c.gray("no")];
      });
      out(fit(table(["venue", "kind", "label", "env", "enabled", "in mandate"], rows, c)));
    },
    mandate: () => {
      const m = host.mandate;
      const pf = m.portfolio;
      panel(`mandate ${m.mandate_id} v${m.version}`, [
        `status ${status() === "active" ? c.green("active") : c.red(status())}${host.paused.value ? c.red(" · kill switch on") : ""}   expires ${m.expires}`,
        `hash ${host.mandateHash}`,
        host.signature.ok ? `signed by ${host.signature.signer} for chain ${host.signature.chainId}, account ${short(host.signature.account)}` : c.yellow(`signature not verified: ${termSafe(host.signature.reason)}`),
        `drawdown breaker ${pf.max_drawdown_24h_pct}%   gross exposure ${usd(pf.max_gross_exposure_usd)}   daily turnover ${usd(pf.max_daily_turnover_usd)}`,
        `auto-approve below ${usd(pf.auto_approve_below_usd)}   ${pf.max_actions_per_minute} actions/min`,
        ...Object.entries(m.venues).map(([id, block]) => `${c.cyan(id.padEnd(12))} ${c.gray(termSafe(JSON.stringify(block)))}`),
      ]);
    },
    portfolio: async () => panel("portfolio", portfolioLines(await host.portfolio.get(), c)),
    positions: async () => {
      const rows = positionRows(await host.portfolio.get());
      out(rows.length ? fit(table(["venue", "kind", "position", "asset", "usd"], rows, c, [4])) : c.gray("no open positions"));
    },
    approvals: async (args) => {
      if (args.length) {
        const [id, verb] = args;
        if (verb !== "approve" && verb !== "reject") return out(c.red("usage: /approvals <id> approve|reject"));
        const a = host.approvals.list().find((x) => x.id === id);
        if (!a || a.status !== "pending") return out(c.red(`no pending approval ${termSafe(id)}`));
        const bound = a.action as { action?: unknown };
        showResult(await decideAndRun(host, a.id, verb === "approve", bound.action, { ...host.context, actor: "operator" }));
        if (verb === "reject") out(c.gray(`  rejected ${a.id}`));
        return;
      }
      const list = host.approvals.list();
      if (!list.length) return out(c.gray("no approvals in this session"));
      const tone = (s: string) => (s === "pending" ? c.yellow(s) : s === "approved" || s === "used" ? c.green(s) : c.gray(s));
      out(fit(table(["id", "status", "action", "usd", "requested by"], list.map((a) => [a.id, tone(a.status), termSafe(a.summary).slice(0, 60), usd(a.usdNotional), termSafe(a.requestedBy)]), c, [3])));
    },
    memory: (args) => {
      if (args.length) {
        const [id, verb] = args;
        if (verb !== "accept" && verb !== "reject") return out(c.red("usage: /memory <id> accept|reject"));
        return out(host.memory.review(id, verb) ? `${verb}ed ${termSafe(id)}` : c.red(`no memory entry ${termSafe(id)}`));
      }
      const rows = host.memory.all().map((e) => [e.id, e.status === "active" ? c.green(e.status) : c.yellow(e.status), e.kind, termSafe(e.text).slice(0, 70)]);
      out(rows.length ? fit(table(["id", "status", "kind", "note"], rows, c)) : c.gray("no notes yet"));
    },
    backtest: async (args) => {
      const [strategy, market, days, scenario] = args;
      const cfg = backtestConfig({ strategy, market, days, scenario }, Date.now());
      startSpin("backtesting");
      try {
        const r = await backtest(cfg, { mandate: host.mandate, mandateHash: host.mandateHash, strategies: host.set.strategies, dataDir: d.paths.data, now: Date.now(), onProgress: (p) => (spinLabel = `backtesting ${Math.round(p * 100)}%`) });
        out(fit(backtestReport(r, c)));
      } finally {
        stopSpin();
      }
    },
    kill: () => {
      host.paused.value = true;
      void host.notifier?.send({ type: "kill-switch", paused: true, by: "operator" });
      out(c.red("kill switch on: only risk-reducing actions pass (repay, withdraw with no debt, reduce-only, cancel). /resume turns it off."));
    },
    resume: () => {
      host.paused.value = false;
      void host.notifier?.send({ type: "kill-switch", paused: false, by: "operator" });
      out(c.green("kill switch off"));
    },
    watch: async (args) => {
      const cfg = host.config.watch;
      if (!cfg) return out(c.gray('no watch block in config.json; add "watch": { "triggers": [...], "budget": { "llmRunsPerDay": 4, "actionsPerDay": 4 } }'));
      if (args[0] === "start") {
        watcher ??= startWatch(cfg);
        watcher.start();
        return out(c.green(`watch on: ${cfg.triggers.length} trigger(s), every ${watcher.status().intervalMs / 1000}s; /watch stop turns it off`));
      }
      if (args[0] === "stop") {
        await watcher?.stop();
        return out(c.gray("watch off"));
      }
      const st = watcher?.status();
      if (!st) return out(c.gray("watch is off; /watch start"));
      const b = st.budget;
      out(`${st.running ? c.green("watching") : c.gray("stopped")}   ${b.day}: agent runs ${b.llmRuns.used}/${b.llmRuns.limit}, actions ${b.actions.used}/${b.actions.limit}${b.error ? c.red(` · ${termSafe(b.error)}`) : ""}`);
      out(fit(table(["trigger", "kind", "value", "state"], st.triggers.map((t) => [t.id, t.kind, t.value === null ? "-" : String(Number(t.value.toPrecision(4))), t.error ? c.red(termSafe(t.error).slice(0, 60)) : t.firing ? c.yellow("firing") : c.green("ok")]), c)));
    },
    new: () => {
      session.reset();
      out(c.gray(`new conversation ${session.id}`));
    },
    sessions: (args) => {
      if (args[0]) {
        session.resume(args[0]);
        return out(`continuing ${session.id} (${session.history.length} messages)`);
      }
      const list = sessionStore(d.paths.sessions).list();
      if (!list.length) return out(c.gray("no saved conversations"));
      out(fit(table(["id", "updated", "messages", "first message"], list.slice(0, 20).map((s) => [s.id === session.id ? c.cyan(s.id) : s.id, new Date(s.updatedAt).toISOString().slice(0, 16).replace("T", " "), String(s.messages), termSafe(s.title).slice(0, 60)]), c, [2])));
      out(c.gray("continue one with /sessions <id>"));
    },
  };

  // ---------- input ----------
  async function onLine(line: string) {
    if (running) return out(c.gray("  a turn is running; Esc stops it"));
    if (busy) return;
    const text = line.trim();
    if (!text) return void prompt();
    busy = true;
    try {
      const routed = routeSlash(text);
      if (!routed) await turn(text);
      else if ("error" in routed) out(c.red(routed.error));
      else await HANDLERS[routed.name](routed.args);
    } catch (e) {
      out(`${c.red("error")} ${msg(e)}`);
    } finally {
      busy = false;
    }
    await prompt();
  }

  let lastSigint = 0;
  function openRl() {
    rl = createInterface({ input, output, terminal: tty, historySize: 200, prompt: promptText });
    rl.on("line", (l) => void onLine(l));
    rl.on("SIGINT", () => {
      if (running) return running.abort();
      const now = Date.now();
      if (now - lastSigint < 1_500) return rl.close();
      lastSigint = now;
      out(c.gray("\n  press Ctrl-C again to quit"));
      rl.prompt();
    });
    rl.on("close", () => {
      if (reopening) return;
      closing = true;
      running?.abort();
      void watcher?.stop();
      stopSpin();
      out(c.gray("bye"));
      done();
    });
  }

  emitKeypressEvents(input);
  input.on("keypress", (_s: string, key: { name?: string } | undefined) => {
    if (key?.name === "escape" && running) {
      running.abort();
      out(c.yellow("  stopping…"));
    }
  });

  // ---------- start ----------
  const ext = host.extensions.map((f) => termSafe(f.startsWith(d.paths.home) ? relative(d.paths.home, f) : f));
  panel(`mandate ${d.version}`, [
    `${c.bold("trading agent")} that can only act inside the mandate you signed`,
    `home ${termSafe(d.paths.home)}   env ${host.config.env}   model ${termSafe(`${session.provider}/${session.model}`)}`,
    `mandate ${host.mandate.mandate_id} v${host.mandate.version} ${c.gray(short(host.mandateHash))}   venues ${host.venues.map((v) => `${v.id} (${v.kind})`).join(", ") || c.yellow("none enabled")}`,
    ...(ext.length ? [`extensions ${ext.join(", ")}`, c.yellow("extensions run in-process with your permissions")] : []),
    c.gray("/help for commands · Esc stops a turn · Ctrl-C twice quits"),
  ], "cyan");
  for (const w of host.warnings) out(c.yellow(`  ! ${termSafe(w)}`));
  openRl();
  await prompt();
  return finished;
}
