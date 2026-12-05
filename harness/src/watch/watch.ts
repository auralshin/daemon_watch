// Watch mode: cheap deterministic triggers evaluated in code on an interval. The LLM runs only when one fires,
// with task text built here from numbers and config ids (never from market or plugin text), within a persisted
// daily budget (UTC day) of runs and execute attempts that fails closed when spent or when its state is unreadable.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { netAsset } from "../core/portfolio.ts";
import { VENUE_ID, type Clock, type Pipeline, type PipelineResult, type Portfolio } from "../core/types.ts";
import type { NotifyEvent } from "../notify/notify.ts";
import { safeText } from "../security/secrets.ts";

const sym = z.string().regex(/^[A-Z0-9]{2,10}$/);
const pct = z.number().positive().max(100);
const common = { id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(), cooldownMs: z.number().int().min(0).optional() };
export const TriggerSchema = z.discriminatedUnion("kind", [
  /** Fires when a lending venue's health factor is below floor + margin (every lending venue unless `venue` is set). */
  z.strictObject({ ...common, kind: z.literal("health"), venue: z.string().regex(VENUE_ID).optional(), floor: z.number().min(1), margin: z.number().min(0) }),
  /** `above`: hourly funding rate as a fraction (0.0005 = 0.05%/h); fires on |rate| above it. */
  z.strictObject({ ...common, kind: z.literal("funding"), market: sym, above: z.number().positive() }),
  /** Fires when any target asset's share of NAV is more than `above` (a fraction) away from its target. */
  z.strictObject({ ...common, kind: z.literal("drift"), targets: z.record(sym, z.number().min(0).max(1)), above: z.number().positive().max(1) }),
  z.strictObject({ ...common, kind: z.literal("liquidation"), below: pct }),
  z.strictObject({ ...common, kind: z.literal("drawdown"), above: pct }),
  /** Fires when the price crosses the level; the first sample only sets the side. */
  z.strictObject({ ...common, kind: z.literal("price"), symbol: sym, above: z.number().positive().optional(), below: z.number().positive().optional() })
    .refine((t) => (t.above === undefined) !== (t.below === undefined), "price trigger: set exactly one of above or below"),
]);
export type Trigger = z.input<typeof TriggerSchema>;
export type TriggerKind = Trigger["kind"];
export const WatchBudgetSchema = z.strictObject({ llmRunsPerDay: z.number().int().min(0), actionsPerDay: z.number().int().min(0) });
export type WatchBudget = z.infer<typeof WatchBudgetSchema>;
export type MarketReader = { price?(symbol: string): Promise<number>; funding?(market: string): Promise<number> };

export type FiredTrigger = { id: string; kind: TriggerKind; value: number; detail: string };
export type WatchTask = { text: string; firedAt: number; triggers: FiredTrigger[] };
export type TickResult = { fired: FiredTrigger[]; ran: boolean; skipped?: string };
export type TriggerStatus = { id: string; kind: TriggerKind; value: number | null; firing: boolean; lastFiredAt: number | null; cooldownUntil: number | null; error: string | null };
export type WatchStatus = {
  running: boolean;
  busy: boolean;
  intervalMs: number;
  lastTickAt: number | null;
  lastError: string | null;
  budget: { day: string; llmRuns: { used: number; limit: number }; actions: { used: number; limit: number }; error: string | null };
  triggers: TriggerStatus[];
  lastRun: { at: number; triggers: string[]; ok: boolean; error: string | null } | null;
};
export type WatcherOptions = {
  triggers: Trigger[];
  budget: WatchBudget;
  snapshot: () => Promise<Portfolio>;
  market?: MarketReader;
  runTask: (task: WatchTask) => Promise<unknown>;
  clock: Clock;
  /** Holds watch.json (budget and cooldowns), e.g. ~/.mandate/data. */
  dataDir: string;
  notify?: (event: NotifyEvent) => Promise<unknown>;
  intervalMs?: number;
};
export type Watcher = ReturnType<typeof createWatcher>;

const DEFAULT_COOLDOWN_MS = 30 * 60_000;
const PORTFOLIO_KINDS = new Set<TriggerKind>(["health", "drift", "liquidation", "drawdown"]);
const StateSchema = z.strictObject({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), llmRuns: z.number().int().min(0), actions: z.number().int().min(0), lastFired: z.record(z.string(), z.number()) });
type State = z.infer<typeof StateSchema>;
type Eval = { value: number | null; firing: boolean; detail: string } | { error: string };

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const num = (n: number) => String(Number(n.toPrecision(4)));
const clean = (e: unknown) => safeText(e instanceof Error ? e.message : String(e), 200);

export function createWatcher(o: WatcherOptions) {
  const budget = WatchBudgetSchema.parse(o.budget);
  const triggers = o.triggers.map((raw, i) => {
    const t = TriggerSchema.parse(raw);
    return { ...t, id: t.id ?? `${t.kind}-${i + 1}`, cooldownMs: t.cooldownMs ?? DEFAULT_COOLDOWN_MS };
  });
  const ids = triggers.map((t) => t.id);
  if (new Set(ids).size !== ids.length) throw new Error("watch: trigger ids must be unique");
  if (triggers.some((t) => t.kind === "funding") && !o.market?.funding) throw new Error("watch: a funding trigger needs market.funding");
  if (triggers.some((t) => t.kind === "price") && !o.market?.price) throw new Error("watch: a price trigger needs market.price");
  const intervalMs = o.intervalMs ?? 60_000;
  const file = join(o.dataDir, "watch.json");

  let stateError: string | null = null;
  let state = load();
  const status = new Map<string, TriggerStatus>(triggers.map((t) => [t.id, { id: t.id, kind: t.kind, value: null, firing: false, lastFiredAt: null, cooldownUntil: null, error: null }]));
  const priceSide = new Map<string, boolean>();
  // Repeat notices (error, or fired while runs are skipped) wait at least 30 min per trigger, whatever its cooldown.
  const noticeGap = new Map(triggers.map((t) => [t.id, Math.max(t.cooldownMs, DEFAULT_COOLDOWN_MS)]));
  const due = (id: string, at: number | undefined, now: number) => at === undefined || now - at >= noticeGap.get(id)!;
  const skipNoticeAt = new Map<string, number>();
  const errorNoticeAt = new Map<string, number>();
  const toldBroken = new Set<string>();
  let lastBreaker: Portfolio["risk"]["breaker"] | undefined;
  let lastTickAt: number | null = null;
  let lastError: string | null = null;
  let lastRun: WatchStatus["lastRun"] = null;
  let inflight: Promise<TickResult> | undefined;
  let running = false;
  let timer: NodeJS.Timeout | undefined;

  function load(): State {
    const fresh: State = { day: utcDay(o.clock.now()), llmRuns: 0, actions: 0, lastFired: {} };
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") stateError = `watch state unreadable (${clean(e)}); fix or remove ${file}`;
      return fresh;
    }
    try {
      return StateSchema.parse(JSON.parse(text));
    } catch {
      stateError = `watch state is corrupt; fix or remove ${file}`;
      return fresh;
    }
  }

  /** False when the state cannot be saved; the caller then refuses to spend. */
  function save(): boolean {
    if (stateError) return false;
    try {
      mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
      return true;
    } catch (e) {
      stateError = `watch state could not be saved (${clean(e)})`;
      return false;
    }
  }

  function rollDay(now: number) {
    const day = utcDay(now);
    if (state.day !== day) state = { ...state, day, llmRuns: 0, actions: 0 };
  }

  /** Spends one unit of a daily budget, saved before use. Returns why not, or undefined when spent. */
  function charge(what: "llmRuns" | "actions"): string | undefined {
    rollDay(o.clock.now());
    if (stateError) return stateError;
    const limit = what === "llmRuns" ? budget.llmRunsPerDay : budget.actionsPerDay;
    const label = what === "llmRuns" ? "LLM run" : "action";
    if (state[what] >= limit) return `daily ${label} budget spent (${state[what]}/${limit}); it resets at 00:00 UTC`;
    state[what]++;
    if (save()) return undefined;
    state[what]--;
    return stateError ?? "watch state could not be saved";
  }

  async function evaluate(t: (typeof triggers)[number], pf: Portfolio | undefined, pfError: string | undefined): Promise<Eval> {
    if (PORTFOLIO_KINDS.has(t.kind) && !pf) return { error: `no portfolio: ${pfError}` };
    const down = pf?.venues.filter((v) => v.error).length ?? 0;
    switch (t.kind) {
      case "health": {
        const venues = pf!.venues.filter((v) => !t.venue || v.venue === t.venue);
        if (t.venue && !venues.length) return { error: `venue ${t.venue} is not in the portfolio` };
        if (venues.some((v) => v.error)) return { error: "a venue snapshot failed" };
        const hfs = venues.filter((v) => v.healthFactor !== undefined);
        if (t.venue && !hfs.length) return { error: `venue ${t.venue} reports no health factor` };
        if (hfs.some((v) => Number.isNaN(v.healthFactor))) return { error: "health factor unreadable" };
        const finite = hfs.filter((v) => Number.isFinite(v.healthFactor));
        if (!finite.length) return { value: null, firing: false, detail: "no debt" };
        const low = finite.reduce((a, b) => (b.healthFactor! < a.healthFactor! ? b : a));
        const hf = low.healthFactor!;
        const name = VENUE_ID.test(low.venue) ? low.venue : "a lending venue";
        return { value: hf, firing: hf < t.floor + t.margin, detail: `${name} health factor ${num(hf)} is below the floor ${num(t.floor)} plus margin ${num(t.margin)}` };
      }
      case "funding": {
        const rate = await o.market!.funding!(t.market);
        if (!Number.isFinite(rate)) return { error: "funding rate unreadable" };
        return { value: rate, firing: Math.abs(rate) > t.above, detail: `${t.market} funding ${num(rate * 100)}%/h is beyond ±${num(t.above * 100)}%/h` };
      }
      case "drift": {
        if (down) return { error: "a venue snapshot failed" };
        if (!Number.isFinite(pf!.navUsd) || pf!.navUsd <= 0) return { error: "NAV is not positive" };
        let worst = { asset: "", weight: 0, target: 0, drift: -1 };
        for (const [asset, target] of Object.entries(t.targets)) {
          const row = pf!.exposure.find((r) => r.asset === netAsset(asset));
          const weight = (row?.netUsd ?? 0) / pf!.navUsd;
          if (!Number.isFinite(weight)) return { error: `${asset} weight unreadable` };
          if (Math.abs(weight - target) > worst.drift) worst = { asset, weight, target, drift: Math.abs(weight - target) };
        }
        if (worst.drift < 0) return { value: null, firing: false, detail: "no targets" };
        return { value: worst.drift, firing: worst.drift > t.above, detail: `${worst.asset} is ${num(worst.weight * 100)}% of NAV against a target of ${num(worst.target * 100)}% (limit ±${num(t.above * 100)} points)` };
      }
      case "liquidation": {
        if (down) return { error: "a venue snapshot failed" };
        const d = pf!.risk.nearestLiquidationPct;
        if (d === null) return { value: null, firing: false, detail: "no liquidatable positions" };
        if (!Number.isFinite(d)) return { error: "liquidation distance unreadable" };
        return { value: d, firing: d < t.below, detail: `the nearest liquidation is ${num(d)}% away, under ${num(t.below)}%` };
      }
      case "drawdown": {
        const dd = pf!.risk.drawdown24hPct;
        if (!Number.isFinite(dd)) return { error: "drawdown unreadable" };
        return { value: dd, firing: dd > t.above, detail: `the 24h drawdown is ${num(dd)}%, above ${num(t.above)}%` };
      }
      case "price": {
        const p = await o.market!.price!(t.symbol);
        if (!Number.isFinite(p) || p <= 0) return { error: "price unreadable" };
        const level = (t.above ?? t.below)!;
        const side = t.above !== undefined ? p > level : p < level;
        const before = priceSide.get(t.id);
        priceSide.set(t.id, side);
        return { value: p, firing: side && before === false, detail: `${t.symbol} at ${num(p)} crossed ${t.above !== undefined ? "above" : "below"} ${num(level)}` };
      }
    }
  }

  async function notify(e: NotifyEvent) {
    try {
      await o.notify?.(e);
    } catch {
      // A notice that fails must not stop the watch.
    }
  }

  async function runTick(): Promise<TickResult> {
    const now = o.clock.now();
    rollDay(now);
    let pf: Portfolio | undefined;
    let pfError: string | undefined;
    if (triggers.some((t) => PORTFOLIO_KINDS.has(t.kind))) {
      try {
        pf = await o.snapshot();
      } catch (e) {
        pfError = clean(e);
      }
    }
    const fired: FiredTrigger[] = [];
    const broke: { id: string; kind: TriggerKind }[] = [];
    const healed: { id: string; kind: TriggerKind }[] = [];
    for (const t of triggers) {
      const r = await evaluate(t, pf, pfError).catch((e): Eval => ({ error: clean(e) }));
      const s = status.get(t.id)!;
      const last = state.lastFired[t.id];
      if ("error" in r) {
        Object.assign(s, { value: null, firing: false, error: r.error });
        if (!toldBroken.has(t.id) && due(t.id, errorNoticeAt.get(t.id), now)) {
          broke.push({ id: t.id, kind: t.kind });
          toldBroken.add(t.id);
          errorNoticeAt.set(t.id, now);
        }
      } else {
        if (toldBroken.delete(t.id)) healed.push({ id: t.id, kind: t.kind });
        Object.assign(s, { value: r.value, firing: r.firing, error: null });
        if (r.firing && r.value !== null && (last === undefined || now - last >= t.cooldownMs)) {
          fired.push({ id: t.id, kind: t.kind, value: r.value, detail: r.detail });
          // Cooldown starts on firing, even when the run is skipped, so a spent budget does not notify every tick.
          state.lastFired[t.id] = now;
        }
      }
      const at = state.lastFired[t.id];
      Object.assign(s, { lastFiredAt: at ?? null, cooldownUntil: at === undefined ? null : at + t.cooldownMs });
    }
    lastTickAt = now;
    lastError = pfError ?? null;
    if (pf) {
      if (pf.risk.breaker === "tripped" && lastBreaker !== "tripped") await notify({ type: "breaker-tripped", drawdownPct: pf.risk.drawdown24hPct });
      lastBreaker = pf.risk.breaker;
    }
    // Error text can quote a venue or RPC, so these notices carry only ids and kinds.
    if (broke.length) await notify({ type: "trigger-error", triggers: broke });
    if (healed.length) await notify({ type: "trigger-recovered", triggers: healed });
    if (!fired.length) return { fired, ran: false };

    const skipped = charge("llmRuns");
    if (skipped) save();
    const told = skipped ? fired.filter((f) => due(f.id, skipNoticeAt.get(f.id), now)) : fired;
    if (skipped) for (const f of told) skipNoticeAt.set(f.id, now);
    const view = told.map(({ id, kind, detail }) => ({ id, kind, detail }));
    if (view.length) await notify({ type: "trigger-fired", triggers: view, run: skipped ? "skipped" : "started", ...(skipped ? { note: skipped } : {}) });
    if (skipped) return { fired, ran: false, skipped };
    const text = [
      `Watch mode: ${fired.length === 1 ? "a trigger" : `${fired.length} triggers`} fired at ${new Date(now).toISOString()}.`,
      ...fired.map((f) => `- ${f.id} (${f.kind}): ${f.detail}.`),
      "Read the portfolio and positions with your tools, then act only if it is needed and the mandate allows it; prefer risk-reducing actions. If nothing should change, say why.",
    ].join("\n");
    try {
      await o.runTask({ text, firedAt: now, triggers: fired });
      lastRun = { at: now, triggers: fired.map((f) => f.id), ok: true, error: null };
    } catch (e) {
      lastRun = { at: now, triggers: fired.map((f) => f.id), ok: false, error: clean(e) };
    }
    return { fired, ran: true };
  }

  function tick(): Promise<TickResult> {
    if (inflight) return inflight;
    const p = runTick().finally(() => {
      inflight = undefined;
    });
    inflight = p;
    return p;
  }

  return {
    tick,
    start() {
      if (running) return;
      running = true;
      const loop = async () => {
        await tick().catch((e) => (lastError = clean(e)));
        if (running) timer = setTimeout(loop, intervalMs);
      };
      void loop();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inflight?.catch(() => undefined);
    },
    /** The pipeline for watch runs: every execute attempt spends one action from the daily budget first; previews are free. */
    guard(p: Pipeline): Pipeline {
      return {
        preview: (raw, ctx) => p.preview(raw, ctx),
        async execute(raw, ctx): Promise<PipelineResult> {
          const why = charge("actions");
          return why ? { status: "rejected", gates: [], reason: `watch budget: ${why}` } : p.execute(raw, ctx);
        },
      };
    },
    status(): WatchStatus {
      rollDay(o.clock.now());
      return {
        running,
        busy: inflight !== undefined,
        intervalMs,
        lastTickAt,
        lastError,
        budget: { day: state.day, llmRuns: { used: state.llmRuns, limit: budget.llmRunsPerDay }, actions: { used: state.actions, limit: budget.actionsPerDay }, error: stateError },
        triggers: [...status.values()].map((s) => ({ ...s })),
        lastRun,
      };
    },
  };
}
