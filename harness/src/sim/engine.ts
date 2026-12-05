// Bar-mode engine. Strategies decide on a closed bar; intents execute at the next bar's open,
// through the real gate pipeline (enforceMandate) or straight to the sim venues (baseline).
import { createHash } from "node:crypto";
import type { Action, Clock, Env, Pipeline, Portfolio } from "../core/types.ts";
import type { Mandate } from "../core/mandate.ts";
import { ActionSchema, createPipeline } from "../core/pipeline.ts";
import { BREAKER_WARN_RATIO } from "../core/portfolio.ts";
import { ApprovalStore, type Approval } from "../security/approvals.ts";
import type { Bar, PortfolioView, RunConfig, RunResult, ScenarioId, SimEvent, SimTrade, Strategy } from "./types.ts";
import { SimClock } from "./clock.ts";
import { EventQueue } from "./queue.ts";
import { rng } from "./rng.ts";
import { Market } from "./market.ts";
import { schedule, type ActiveScenario } from "./scenarios.ts";
import { computeMetrics, drawdownCurve } from "./metrics.ts";
import type { Dataset } from "./data/load.ts";
import { DEFAULT_SIM_VENUES, Ledger, type SimVenue } from "./venues/common.ts";
import { createSimPerp } from "./venues/perp.ts";
import { createSimLending } from "./venues/lending.ts";
import { createSimAmm } from "./venues/amm.ts";

const DAY = 86_400_000;
const DUST_USD = 0.01;
export type LoadedMandate = { mandate: Mandate; hash: `0x${string}` };
type Params = Record<string, number | string | boolean>;

export type EngineOpts = {
  seed: string;
  strategy: Strategy;
  params: Params;
  market: string;
  intervalMs: number;
  initialCashUsd: number;
  feesBps: { taker: number; maker: number };
  frictions?: RunConfig["frictions"];
  enforceMandate: boolean;
  mandate: LoadedMandate;
  clock: Clock;
  env: Extract<Env, "sim" | "paper">;
  scenarios?: ActiveScenario[];
  venues?: RunConfig["venues"];
};

/** No human approves inside a simulation, so held actions stay held. Sequential ids keep a seed's run byte-identical. */
class HeldApprovals extends ApprovalStore {
  private n = 0;
  override request(action: unknown, meta: { summary: string; usdNotional: number; requestedBy: string; reason: string }): Approval {
    return { id: `sim-held-${++this.n}`, actionHash: "", action, binding: {}, ...meta, status: "pending", createdAt: 0, expiresAt: 0 };
  }
  override consume(): boolean {
    return false;
  }
}

/** Strategy params from an untrusted request: only known keys, same type as the default, finite numbers. */
export function mergeParams(defaults: Params, over: Params | undefined): Params {
  const out = { ...defaults };
  for (const [k, v] of Object.entries(over ?? {})) {
    if (!Object.hasOwn(defaults, k)) throw new Error(`unknown strategy parameter "${k}"`);
    if (typeof v !== typeof defaults[k] || (typeof v === "number" && !Number.isFinite(v))) throw new Error(`parameter "${k}" must be a ${typeof defaults[k]}`);
    out[k] = v;
  }
  return out;
}

export class Engine {
  readonly market: Market;
  readonly ledger: Ledger;
  readonly equity: { t: number; v: number }[] = [];
  readonly trades: SimTrade[] = [];
  readonly gateRejections: Record<string, number> = {};
  readonly markers: { t: number; id: ScenarioId; phase: "start" | "end" }[] = [];
  readonly pf: PortfolioView;
  private readonly o: EngineOpts;
  private readonly perp;
  private readonly v3;
  private readonly v4;
  private readonly amm;
  readonly venues: SimVenue[];
  readonly pipeline?: Pipeline;
  readonly approvals?: ApprovalStore;
  private pending: { actor: string; action: Action }[] = [];
  /** Decreasing equity samples over the last 24h, for the drawdown breaker. */
  private window: { t: number; v: number }[] = [];
  private cur: Bar | undefined;
  private barsSeen = 0;
  private exposedBars = 0;

  constructor(o: EngineOpts) {
    this.o = o;
    this.market = new Market({ market: o.market, intervalMs: o.intervalMs, clock: o.clock, scenarios: o.scenarios, halfSpreadBps: o.frictions?.halfSpreadBps });
    this.ledger = new Ledger(o.initialCashUsd);
    const base = { market: this.market, ledger: this.ledger, env: o.env };
    const ids = { ...DEFAULT_SIM_VENUES, ...o.venues };
    this.perp = createSimPerp({ ...base, rng: rng(o.seed).fork("fills"), fees: o.feesBps, impactMult: o.frictions?.impactMult, id: ids.perp });
    // Another lending id runs on the v3 model; "aave-v4" picks the v4 model, which keeps its id.
    this.v3 = createSimLending({ ...base, version: "aave-v3", id: ids.lending === "aave-v4" ? "aave-v3" : ids.lending });
    this.v4 = createSimLending({ ...base, version: "aave-v4" });
    this.amm = createSimAmm({ ...base, impactMult: o.frictions?.impactMult, id: ids.spot });
    this.venues = [this.perp, this.v3, this.v4, this.amm] as SimVenue[];
    if (o.enforceMandate) {
      this.approvals = new HeldApprovals(() => o.clock.now());
      this.pipeline = createPipeline({
        adapters: Object.fromEntries(this.venues.map((v) => [v.adapter.id, v.adapter])),
        approvals: this.approvals,
        portfolio: () => this.portfolio(),
        dryRun: false,
      });
    }
    this.pf = {
      equityUsd: () => this.equityNow(),
      cashUsd: () => this.ledger.cash * this.market.price("USDC"),
      positions: () => this.venues.flatMap((v) => v.positions()),
      openOrders: () => this.perp.resting().map(({ cloid, market, side, px, size }) => ({ cloid, market, side, px, size })),
      healthFactor: (v) => [this.v3, this.v4].find((l) => l.adapter.id === v)?.healthFactor() ?? Number.POSITIVE_INFINITY,
      venueOf: (k) => ids[k],
    };
  }

  equityNow(): number {
    return this.venues.reduce((s, v) => s + v.equity(), this.ledger.cash * this.market.price("USDC"));
  }
  gross(): number {
    return this.venues.reduce((s, v) => s + v.gross(), 0);
  }

  /** History for warm-up (paper mode): no trading on it, and intents decided before it are dropped as stale. */
  seed(bars: Bar[]): void {
    if (bars.length) this.pending = [];
    for (const b of bars) this.market.pushBar(b);
    if (bars.length) this.market.setMid(bars[bars.length - 1].c);
    this.barsSeen += bars.length;
  }

  recordEquity(): void {
    const t = this.o.clock.now(), v = this.equityNow();
    this.equity.push({ t, v });
    while (this.window.length && this.window[this.window.length - 1].v <= v) this.window.pop();
    this.window.push({ t, v });
  }

  drawdown24h(): number {
    const now = this.o.clock.now(), eq = this.equityNow();
    while (this.window.length && this.window[0].t < now - DAY) this.window.shift();
    const peak = Math.max(eq, this.window[0]?.v ?? eq);
    return peak > 0 ? Math.max(0, ((peak - eq) / peak) * 100) : 0;
  }

  async portfolio(): Promise<Portfolio> {
    const venues = [];
    for (const v of this.venues) venues.push(await v.adapter.snapshot());
    const hfs = venues.map((s) => s.healthFactor).filter((x): x is number => x !== undefined && Number.isFinite(x));
    const liq = venues.map((s) => s.liquidationDistancePct).filter((x): x is number => x !== undefined && Number.isFinite(x));
    const dd = this.drawdown24h();
    const max = this.o.mandate.mandate.portfolio.max_drawdown_24h_pct;
    return {
      asOf: this.o.clock.now(),
      navUsd: this.equityNow(),
      grossExposureUsd: this.gross(),
      venues,
      exposure: [],
      risk: { minHealthFactor: hfs.length ? Math.min(...hfs) : null, nearestLiquidationPct: liq.length ? Math.min(...liq) : null, drawdown24hPct: dd, breaker: dd >= max ? "tripped" : dd >= BREAKER_WARN_RATIO * max ? "warn" : "ok" },
    };
  }

  /** Bar open: the decided intents execute at the open price. */
  async open(raw: Bar): Promise<void> {
    this.cur = this.market.transform(raw);
    this.market.setMid(this.cur.o);
    await this.guardStaleOracle();
    const batch = this.pending;
    this.pending = [];
    for (const p of batch) await this.execute(p.actor, p.action);
  }

  /** Bar close: venue fills and liquidations over the bar, then mark, breaker, and the strategy's decision. */
  async close(): Promise<void> {
    const bar = this.cur;
    if (!bar) return;
    this.cur = undefined;
    const t = this.o.clock.now();
    await this.guardStaleOracle();
    for (const v of this.venues) for (const f of v.intrabar(bar)) this.trades.push({ t, action: f.action, status: "executed", px: f.px, size: f.size, usd: f.usd });
    this.market.setMid(bar.c);
    this.market.pushBar(bar);
    for (const v of this.venues) v.accrue(this.o.intervalMs);
    this.recordEquity();
    this.barsSeen++;
    if (this.gross() > DUST_USD) this.exposedBars++;
    this.decide({ kind: "bar", t, market: this.o.market, bar });
  }

  funding(t: number, rateHourly: number): void {
    const rate = this.market.setFunding(rateHourly);
    this.perp.funding(rate);
    this.decide({ kind: "funding", t, market: this.o.market, rateHourly: rate });
  }

  scenario(ev: { t: number; id: ScenarioId; phase: "start" | "end" }): void {
    if (ev.id === "oracle-stale") {
      if (ev.phase === "start") this.market.freezeOracle();
      else this.market.unfreezeOracle();
    }
    this.markers.push(ev);
    this.decide({ kind: "scenario", ...ev });
  }

  metrics() {
    const l = this.ledger;
    return computeMetrics(this.equity, this.o.intervalMs, { closed: l.closed, trades: l.fills, turnoverUsd: l.turnoverUsd, feesUsd: l.feesUsd, fundingUsd: l.fundingUsd, lpFeesUsd: l.lpFeesUsd, lvrUsd: l.lvrUsd }, this.barsSeen ? (this.exposedBars / this.barsSeen) * 100 : 0);
  }

  private decide(ev: SimEvent): void {
    if (!this.barsSeen || this.barsSeen < this.o.strategy.warmup) return;
    let out: Action[];
    try {
      out = this.o.strategy.onEvent(ev, this.market, this.pf, this.o.params);
    } catch (e) {
      throw new Error(`strategy ${this.o.strategy.id} failed on ${ev.kind} at ${ev.t}: ${(e as Error).message}`);
    }
    for (const action of out) this.pending.push({ actor: `sim:${this.o.strategy.id}`, action });
  }

  private async execute(actor: string, action: Action): Promise<void> {
    const t = this.o.clock.now();
    const m = this.o.mandate;
    if (this.pipeline) {
      const r = await this.pipeline.execute(action, { actor, env: this.o.env, clock: this.o.clock, mandate: m.mandate, mandateHash: m.hash });
      const blocked = r.gates.find((g) => !g.pass);
      if (blocked && (r.status === "rejected" || r.status === "needs-approval")) {
        const key = `${blocked.n} ${blocked.name}`;
        this.gateRejections[key] = (this.gateRejections[key] ?? 0) + 1;
      }
      const f = r.fill ?? {};
      const n = (x: unknown) => (typeof x === "number" ? x : undefined);
      this.trades.push({ t, action: r.action ?? action, status: r.status, px: n(f.px), size: n(f.size), usd: n(f.usd), blockedGate: blocked });
      return;
    }
    const parsed = ActionSchema.safeParse(action);
    if (!parsed.success) {
      this.trades.push({ t, action, status: "error" });
      return;
    }
    const a = parsed.data as Action;
    const venue = this.venues.find((v) => v.adapter.id === a.venue);
    if (!venue) {
      this.trades.push({ t, action: a, status: "error" });
      return;
    }
    const res = venue.direct(a);
    this.trades.push({ t, action: a, status: res.ok ? "executed" : "reverted", px: res.fill?.px, size: res.fill?.size, usd: res.fill?.usd });
  }

  /** Fail closed while the oracle is stale: pull resting quotes that would add risk if filled. */
  private async guardStaleOracle(): Promise<void> {
    if (!this.pipeline || !this.market.oracleStale()) return;
    for (const o of this.perp.resting()) if (!o.reduceOnly) await this.execute("harness:oracle-guard", { venue: this.perp.adapter.id, type: "cancel", market: o.market, cloid: o.cloid, rationale: "oracle stale" });
  }
}

type QEvent =
  | { kind: "open"; t: number; bar: Bar }
  | { kind: "bar"; t: number }
  | { kind: "funding"; t: number; rateHourly: number }
  | { kind: "scenario"; t: number; id: ScenarioId; phase: "start" | "end" };

export type RunPart = Pick<RunResult, "equity" | "trades" | "metrics" | "gateRejections" | "scenarioMarkers">;

export async function runOnce(cfg: RunConfig, strategy: Strategy, data: Dataset, mandate: LoadedMandate, enforce: boolean, onProgress?: (p: number) => void): Promise<RunPart> {
  const clock = new SimClock(data.start);
  const scenarios = schedule(cfg.scenarios, data.start, data.end, data.intervalMs);
  const engine = new Engine({
    seed: cfg.seed, strategy, params: mergeParams(strategy.defaults, cfg.params), market: data.market, intervalMs: data.intervalMs,
    initialCashUsd: cfg.initialCashUsd, feesBps: cfg.feesBps, frictions: cfg.frictions, enforceMandate: enforce, mandate, clock, env: "sim", scenarios, venues: cfg.venues,
  });
  await replay(engine, clock, data, scenarios, { onProgress });
  return { equity: engine.equity, trades: engine.trades, metrics: engine.metrics(), gateRejections: engine.gateRejections, scenarioMarkers: engine.markers };
}

/** Plays the data through the engine in time order; afterClose runs after each bar close, before the next open. */
export async function replay(engine: Engine, clock: SimClock, data: Dataset, scenarios: ActiveScenario[], o: { onProgress?: (p: number) => void; afterClose?: () => Promise<void> } = {}): Promise<void> {
  const q = new EventQueue<QEvent>();
  for (const bar of data.bars) {
    q.push({ kind: "open", t: bar.t, bar });
    q.push({ kind: "bar", t: bar.t + data.intervalMs });
  }
  for (const f of data.funding) q.push({ kind: "funding", t: f.t, rateHourly: f.rateHourly });
  for (const s of scenarios) {
    if (s.start >= data.end) continue;
    q.push({ kind: "scenario", t: Math.max(s.start, data.start), id: s.id, phase: "start" });
    if (s.end <= data.end) q.push({ kind: "scenario", t: s.end, id: s.id, phase: "end" });
  }
  engine.recordEquity();
  const total = q.size;
  let i = 0;
  for (let ev = q.pop(); ev; ev = q.pop()) {
    clock.advanceTo(ev.t);
    if (ev.kind === "open") await engine.open(ev.bar);
    else if (ev.kind === "bar") {
      await engine.close();
      await o.afterClose?.();
    } else if (ev.kind === "funding") engine.funding(ev.t, ev.rateHourly);
    else engine.scenario(ev);
    // Yield now and then so a long backtest does not starve the server's event loop.
    if (++i % 2000 === 0) {
      o.onProgress?.(i / total);
      await new Promise((r) => setImmediate(r));
    }
  }
  o.onProgress?.(1);
}

export const runIdFor = (cfg: RunConfig) => `run-${createHash("sha256").update(JSON.stringify(cfg)).digest("hex").slice(0, 16)}`;

/** With enforceMandate, also runs the same strategy ungated for the baseline ("ghost") curve. */
export async function runBacktest(cfg: RunConfig, deps: { strategy: Strategy; data: Dataset; mandate: LoadedMandate; onProgress?: (p: number) => void }): Promise<RunResult> {
  const { strategy, data, mandate, onProgress } = deps;
  const split = cfg.enforceMandate ? 0.5 : 1;
  const main = await runOnce(cfg, strategy, data, mandate, cfg.enforceMandate, (p) => onProgress?.(p * split));
  const base = cfg.enforceMandate ? await runOnce(cfg, strategy, data, mandate, false, (p) => onProgress?.(0.5 + p / 2)) : undefined;
  return {
    runId: runIdFor(cfg),
    config: cfg,
    status: "done",
    equity: main.equity,
    drawdown: drawdownCurve(main.equity),
    ...(base ? { baseline: base.equity, baselineMetrics: base.metrics } : {}),
    trades: main.trades,
    metrics: main.metrics,
    gateRejections: main.gateRejections,
    scenarioMarkers: main.scenarioMarkers,
    dataHash: data.hash,
  };
}
