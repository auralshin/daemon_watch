// Strategy Lab: backtest any strategy on Hyperliquid history or a synthetic path, under stress scenarios, through the
// real checks (or without them, as a baseline); paper trade on live prices; price options.
import { Activity, useEffect, useMemo, useState } from "react";
import { ApiError, api, waitForRun } from "../../api/client.ts";
import { useApi, useAppState } from "../../api/hooks.ts";
import { useStream } from "../../api/stream.ts";
import type { Metrics, PaperConfig, PaperSnapshot, RunConfig, RunResult, ScenarioId, ScenarioInfo, SimTrade, StrategyInfo } from "../../api/types.ts";
import type { ChartMarker } from "../../lib/charts.ts";
import { useRegisterCommands } from "../../lib/commands.ts";
import { fmtDateTime, fmtNum, fmtPct, fmtUsd, pnl } from "../../lib/format.ts";
import { useHotkeys } from "../../lib/keys.ts";
import { venueName } from "../../lib/venues.ts";
import { Button, Empty, Field, Input, Panel, Pill, Select, Skeleton, Stat, Switch, Table, Tabs, UntrustedText, toast, type Column, type Tone } from "../../ui/index.ts";
import { BlackScholesPanel } from "./BlackScholes.tsx";
import { EquityView } from "./EquityView.tsx";
import {
  DEFAULT_COSTS,
  DEFAULT_DATA,
  appendPoint,
  checkLabel,
  draftFromDefaults,
  drawdownFromEquity,
  fillState,
  gateBars,
  orderRows,
  orderWords,
  parsePaper,
  parseRun,
  type CostDraft,
  type DataDraft,
  type LabDraft,
  type OrderRow,
  type PaperInterval,
  type ParamDraft,
} from "./form.ts";
import "./lab.css";

type Pt = { t: number; v: number };
type Mode = "backtest" | "paper";
type View = "run" | "pricing";
type Bt = { s: "idle" } | { s: "submitting"; cfg: RunConfig } | { s: "running"; runId: string; cfg: RunConfig; startedAt: number } | { s: "done"; result: RunResult } | { s: "error"; error: string };
type Paper =
  | { s: "idle" }
  | { s: "starting" }
  | { s: "live" | "stopped"; id: string; cfg: PaperConfig; startedAt: number; snap: PaperSnapshot | null; equity: readonly Pt[]; error?: string }
  | { s: "error"; error: string };

const MARKETS = ["ETH", "BTC", "SOL"];
const RANGE_TABS = ["30", "90", "180"].map((id) => ({ id, label: `${id}d` }));
const PAPER_TABS = (["1m", "5m", "15m", "1h"] as const satisfies readonly PaperInterval[]).map((id) => ({ id, label: id }));
const RESULT: Record<string, { word: string; tone: Tone }> = {
  executed: { word: "Executed", tone: "neutral" },
  "dry-run": { word: "Dry run", tone: "neutral" },
  previewed: { word: "Checked", tone: "neutral" },
  rejected: { word: "Blocked", tone: "down" },
  reverted: { word: "Reverted", tone: "down" },
  error: { word: "Error", tone: "down" },
  "needs-approval": { word: "Needs approval", tone: "warn" },
};
const FILL = { filled: "Filled", partly: "Partly filled", none: "Not filled" } as const;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cap = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
const words = (k: string) => cap(k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ").toLowerCase());
// A parameter's unit, read from its name: notionalUsd is dollars, widthPct a percent.
const PARAM_UNITS: [RegExp, { prefix?: string; suffix?: string }][] = [[/Usd$/, { prefix: "$" }], [/Pct$/, { suffix: "%" }], [/Bps$/, { suffix: "bp" }], [/Bars$/, { suffix: "bars" }]];

/** `fmt(v, true)` puts a plus on gains, for the Difference column. */
type MetricRow = { key: keyof Metrics; label: string; fmt: (v: number, sign?: boolean) => string; signed?: boolean; better?: "up" | "down" };
const pct = (dp = 2) => (v: number, sign?: boolean) => fmtPct(v, { dp, sign });
const num = (dp = 2) => (v: number, sign?: boolean) => `${sign && v > 0 ? "+" : ""}${fmtNum(v, dp)}`;
const METRICS: MetricRow[] = [
  { key: "totalReturnPct", label: "Total return", fmt: pct(), signed: true, better: "up" },
  { key: "cagrPct", label: "Annualised return", fmt: pct(), signed: true, better: "up" },
  { key: "sharpe", label: "Sharpe ratio", fmt: num(), better: "up" },
  { key: "sortino", label: "Sortino ratio", fmt: num(), better: "up" },
  { key: "maxDrawdownPct", label: "Max drawdown", fmt: pct(), better: "down" },
  { key: "calmar", label: "Calmar ratio", fmt: num(), better: "up" },
  { key: "volAnnPct", label: "Volatility (yearly)", fmt: pct(), better: "down" },
  { key: "winRatePct", label: "Win rate", fmt: pct(1), better: "up" },
  { key: "profitFactor", label: "Profit factor", fmt: num(), better: "up" },
  { key: "trades", label: "Trades", fmt: num(0) },
  { key: "turnoverUsd", label: "Turnover", fmt: (v, sign) => fmtUsd(v, { compact: true, sign }) },
  { key: "feesUsd", label: "Fees", fmt: (v, sign) => fmtUsd(v, { sign }), better: "down" },
  { key: "fundingUsd", label: "Funding", fmt: (v, sign) => fmtUsd(v, { sign }), signed: true, better: "up" },
  { key: "exposureTimePct", label: "Time in market", fmt: pct(1) },
];
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export default function LabScreen() {
  const strategies = useApi(() => api.simStrategies(), []);
  const scenarios = useApi(() => api.simScenarios(), []);
  const [mode, setMode] = useState<Mode>("backtest");
  const [view, setView] = useState<View>("run");
  const [strategyId, setStrategyId] = useState("");
  const strat = strategies.data?.find((s) => s.id === strategyId) ?? strategies.data?.[0];
  const [drafts, setDrafts] = useState<Record<string, ParamDraft>>({});
  const params = strat ? (drafts[strat.id] ?? draftFromDefaults(strat.defaults)) : {};
  const [data, setData] = useState<DataDraft>(DEFAULT_DATA);
  const [costs, setCosts] = useState<CostDraft>(DEFAULT_COSTS);
  const [picked, setPicked] = useState<ScenarioId[]>([]);
  const [enforce, setEnforce] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [paperMarket, setPaperMarket] = useState("ETH");
  const [paperInterval, setPaperInterval] = useState<PaperInterval>("1m");
  const [bt, setBt] = useState<Bt>({ s: "idle" });
  const [paper, setPaper] = useState<Paper>({ s: "idle" });

  const draft = (): LabDraft | null => (strat ? { strategy: strat.id, defaults: strat.defaults, params, costs, enforceMandate: enforce } : null);

  async function runBacktest() {
    const f = draft();
    if (!f || bt.s === "submitting" || bt.s === "running") return;
    const r = parseRun(f, data, picked, Date.now());
    if (!r.ok) {
      setErrors(r.errors);
      toast({ title: "Check the highlighted fields", body: Object.values(r.errors)[0], tone: "warn" });
      return;
    }
    setErrors({});
    setView("run");
    setBt({ s: "submitting", cfg: r.value });
    try {
      const { runId } = await api.simRun(r.value);
      setBt({ s: "running", runId, cfg: r.value, startedAt: Date.now() });
    } catch (e) {
      setBt({ s: "error", error: msg(e) });
    }
  }

  // Polling lives in an effect keyed on the run id, so hiding the screen pauses it and showing it resumes.
  const pendingId = bt.s === "running" ? bt.runId : null;
  useEffect(() => {
    if (!pendingId) return;
    const ctrl = new AbortController();
    const settle = (next: Bt) => setBt((cur) => (cur.s === "running" && cur.runId === pendingId ? next : cur));
    waitForRun(pendingId, { signal: ctrl.signal, intervalMs: 600 }).then(
      (result) => settle(result.status === "error" ? { s: "error", error: result.error ?? "the run failed" } : { s: "done", result }),
      (e) => !ctrl.signal.aborted && settle({ s: "error", error: msg(e) }),
    );
    return () => ctrl.abort();
  }, [pendingId]);

  async function startPaper() {
    const f = draft();
    if (!f || paper.s === "starting" || paper.s === "live") return;
    const r = parsePaper(f, paperMarket, paperInterval);
    if (!r.ok) {
      setErrors(r.errors);
      toast({ title: "Check the highlighted fields", body: Object.values(r.errors)[0], tone: "warn" });
      return;
    }
    setErrors({});
    setView("run");
    setPaper({ s: "starting" });
    try {
      const { id } = await api.paperStart(r.value);
      setPaper({ s: "live", id, cfg: r.value, startedAt: Date.now(), snap: null, equity: [] });
    } catch (e) {
      setPaper({ s: "error", error: msg(e) });
    }
  }
  const gone = (id: string) => setPaper((cur) => (cur.s === "live" && cur.id === id ? { ...cur, s: "stopped", error: "the server no longer has this session (restarted or evicted)" } : cur));
  async function stopPaper() {
    if (paper.s !== "live") return;
    const id = paper.id;
    try {
      await api.paperStop(id);
      const snap = await api.paperSnapshot(id);
      setPaper((cur) => (cur.s === "live" && cur.id === id ? { ...cur, s: "stopped", snap, equity: snap.equity } : cur));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) gone(id);
      else toast({ title: "Could not stop the paper session", body: msg(e), tone: "down" });
    }
  }

  const liveId = paper.s === "live" ? paper.id : null;
  useEffect(() => {
    if (!liveId) return;
    const ctrl = new AbortController();
    const poll = () =>
      api.paperSnapshot(liveId, ctrl.signal).then(
        (snap) => {
          const error = "error" in snap && typeof snap.error === "string" ? snap.error : undefined;
          setPaper((cur) => (cur.s === "live" && cur.id === liveId ? { ...cur, s: snap.running ? "live" : "stopped", snap, equity: snap.equity, error } : cur));
        },
        (e) => e instanceof ApiError && e.status === 404 && gone(liveId),
      );
    void poll();
    const t = setInterval(poll, 3000);
    return () => {
      clearInterval(t);
      ctrl.abort();
    };
  }, [liveId]);
  useStream("sim", (e) => {
    const p = e.progress;
    if (!liveId || e.runId !== liveId || typeof p !== "object" || !p) return;
    setPaper((cur) => (cur.s === "live" && cur.id === liveId ? { ...cur, equity: appendPoint(cur.equity, p) } : cur));
  });

  const busy = mode === "backtest" ? bt.s === "submitting" || bt.s === "running" : paper.s === "starting";
  const go = () => void (mode === "backtest" ? runBacktest() : paper.s === "live" ? stopPaper() : startPaper());
  useHotkeys({ "mod+enter": go }, { inInputs: true });
  useRegisterCommands([
    { id: "lab.run", title: "Run backtest", group: "Lab", hint: "⌘↵", keywords: "simulate strategy sim", run: () => (setMode("backtest"), void runBacktest()) },
    { id: "lab.paper", title: paper.s === "live" ? "Stop paper trading" : "Start paper trading", group: "Lab", keywords: "simulate live", run: () => (setMode("paper"), void (paper.s === "live" ? stopPaper() : startPaper())) },
    ...(strategies.data ?? []).map((s) => ({ id: `lab.strategy.${s.id}`, title: `Strategy: ${s.name}`, group: "Lab", keywords: s.kind, run: () => setStrategyId(s.id) })),
  ]);

  return (
    <div className="screen-pad screen-capped lab">
      <Tabs className="lab-tabs" value={view} onChange={setView} aria-label="Lab view" tabs={[{ id: "run", label: mode === "backtest" ? "Backtest" : "Paper trading" }, { id: "pricing", label: "Option pricing" }]} />
      {/* Hidden, not unmounted: the forms keep their inputs across a switch and the chart is rebuilt on return. */}
      <Activity mode={view === "run" ? "visible" : "hidden"}>
      <Panel
        className="lab-left"
        title="Setup"
        actions={<Tabs size="sm" variant="segmented" value={mode} onChange={setMode} aria-label="Mode" tabs={[{ id: "backtest", label: "Backtest" }, { id: "paper", label: paper.s === "live" ? "Paper (live)" : "Paper" }]} />}
        footer={
          strat && (
            <div className="lab-foot">
              <Switch checked={enforce} onChange={setEnforce} tone="guard" label="Enforce the mandate" />
              {!enforce && <p className="warn t-12 lab-note">Orders skip the eight checks, so nothing is blocked.</p>}
              {mode === "backtest" ? (
                <Button variant="primary" size="lg" block kbd="⌘↵" loading={busy} onClick={go}>{busy ? "Running backtest" : "Run backtest"}</Button>
              ) : paper.s === "live" ? (
                <Button variant="danger" size="lg" block kbd="⌘↵" onClick={go}>Stop paper trading</Button>
              ) : (
                <Button variant="primary" size="lg" block kbd="⌘↵" loading={busy} onClick={go}>Start paper trading</Button>
              )}
            </div>
          )
        }
      >
        {strategies.error && !strategies.data ? (
          <Empty title="Could not load strategies.">{strategies.error}</Empty>
        ) : !strat ? (
          strategies.loading ? <Skeleton rows={10} height={22} /> : <Empty title="The server lists no strategies." />
        ) : (
          <div className="lab-form">
            <section className="lab-sec">
              <h3 className="lab-h">Strategy</h3>
              <Select aria-label="Strategy" value={strat.id} onChange={(e) => setStrategyId(e.target.value)}>
                {(strategies.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
              {errors.strategy && <span className="field-msg down">{errors.strategy}</span>}
              <p className="dim t-12 lab-note">{strat.description}</p>
              <ParamsForm s={strat} draft={params} errors={errors} onChange={(next) => setDrafts((d) => ({ ...d, [strat.id]: next }))} onReset={() => setDrafts((d) => ({ ...d, [strat.id]: draftFromDefaults(strat.defaults) }))} />
            </section>

            <section className="lab-sec">
              {mode === "backtest" ? (
                <DataForm d={data} set={setData} errors={errors} />
              ) : (
                <>
                  <h3 className="lab-h">Data</h3>
                  <div className="lab-fields">
                    <Field label="Market" className="lab-span" error={errors.market}>
                      <Select value={paperMarket} onChange={(e) => setPaperMarket(e.target.value)}>{MARKETS.map((m) => <option key={m}>{m}</option>)}</Select>
                    </Field>
                    <Field label="Bar" className="lab-span">
                      <Tabs size="sm" variant="segmented" value={paperInterval} onChange={setPaperInterval} aria-label="Paper bar size" tabs={PAPER_TABS} />
                    </Field>
                  </div>
                  <p className="dim t-12 lab-note">Live Hyperliquid prices and funding, simulated fills. Nothing is sent to a venue.</p>
                </>
              )}
              <CostsForm c={costs} set={setCosts} errors={errors} />
            </section>

            {mode === "backtest" && <ScenarioPicker list={scenarios.data} error={scenarios.error} picked={picked} setPicked={setPicked} />}
          </div>
        )}
      </Panel>

      <div className="lab-view">{mode === "backtest" ? <BacktestResults bt={bt} scenarios={scenarios.data} /> : <PaperResults paper={paper} />}</div>
      </Activity>
      <Activity mode={view === "pricing" ? "visible" : "hidden"}>
        <BlackScholesPanel />
      </Activity>
    </div>
  );
}

function ParamsForm({ s, draft, errors, onChange, onReset }: { s: StrategyInfo; draft: ParamDraft; errors: Record<string, string>; onChange: (d: ParamDraft) => void; onReset: () => void }) {
  const keys = Object.keys(s.defaults);
  if (!keys.length) return null;
  return (
    <>
      <div className="row t-12 dim">
        <span>Needs <span className="num">{s.warmup}</span> bars of history first</span>
        <span className="grow" />
        <button type="button" className="lab-link" onClick={onReset}>Reset</button>
      </div>
      <div className="lab-fields">
        {keys.map((k) => {
          const d = s.defaults[k];
          const v = draft[k];
          if (typeof d === "boolean")
            return (
              <div key={k} className="lab-span">
                <Switch checked={v === true} onChange={(b) => onChange({ ...draft, [k]: b })} label={words(k)} />
              </div>
            );
          const unit = typeof d === "number" ? PARAM_UNITS.find(([re]) => re.test(k)) : undefined;
          return (
            <Field key={k} label={words(unit ? k.replace(unit[0], "") : k)} error={errors[`param.${k}`]}>
              <Input mono={typeof d === "number"} inputMode={typeof d === "number" ? "decimal" : undefined} value={typeof v === "string" ? v : ""} invalid={!!errors[`param.${k}`]} placeholder={String(d)} {...unit?.[1]} onChange={(e) => onChange({ ...draft, [k]: e.target.value })} />
            </Field>
          );
        })}
      </div>
    </>
  );
}

function DataForm({ d, set, errors }: { d: DataDraft; set: (f: (d: DataDraft) => DataDraft) => void; errors: Record<string, string> }) {
  const up = <K extends keyof DataDraft>(k: K, v: DataDraft[K]) => set((x) => ({ ...x, [k]: v }));
  return (
    <>
      <div className="row">
        <h3 className="lab-h">Data</h3>
        <span className="grow" />
        <Tabs size="sm" variant="segmented" value={d.source} onChange={(v) => up("source", v)} aria-label="Data source" tabs={[{ id: "hyperliquid", label: "Hyperliquid" }, { id: "synthetic", label: "Synthetic" }]} />
      </div>
      {d.source === "hyperliquid" ? (
        <div className="lab-fields">
          <Field label="Market" error={errors.market}>
            <Select value={d.market} onChange={(e) => up("market", e.target.value)}>{MARKETS.map((m) => <option key={m}>{m}</option>)}</Select>
          </Field>
          <Field label="Interval">
            <Tabs variant="segmented" value={d.interval} onChange={(v) => up("interval", v)} aria-label="Interval" tabs={[{ id: "1h", label: "1h" }, { id: "4h", label: "4h" }, { id: "1d", label: "1d" }]} />
          </Field>
          <Field label="Range" error={errors.days} className="lab-span">
            <div className="row lab-range">
              <Input mono inputMode="numeric" className="grow" value={d.days} suffix="days" invalid={!!errors.days} onChange={(e) => up("days", e.target.value)} />
              <Tabs variant="segmented" value={d.days} onChange={(v) => up("days", v)} aria-label="Range presets" tabs={RANGE_TABS} />
            </div>
          </Field>
        </div>
      ) : (
        <div className="lab-fields">
          <Field label="Price model" className="lab-span">
            <Tabs size="sm" variant="segmented" value={d.model} onChange={(v) => up("model", v)} aria-label="Price model" tabs={[{ id: "gbm", label: "Random walk" }, { id: "merton", label: "Random walk with jumps" }]} />
          </Field>
          <Field label="Market" error={errors.market}>
            <Input mono value={d.market} onChange={(e) => up("market", e.target.value)} />
          </Field>
          <Field label="Start price" error={errors.startPx}>
            <Input mono inputMode="decimal" prefix="$" value={d.startPx} invalid={!!errors.startPx} onChange={(e) => up("startPx", e.target.value)} />
          </Field>
          <Field label="Bars" error={errors.bars}>
            <Input mono inputMode="numeric" value={d.bars} invalid={!!errors.bars} onChange={(e) => up("bars", e.target.value)} />
          </Field>
          <Field label="Bar size" error={errors.intervalMin}>
            <Input mono inputMode="numeric" value={d.intervalMin} suffix="min" invalid={!!errors.intervalMin} onChange={(e) => up("intervalMin", e.target.value)} />
          </Field>
          <Field label="Drift" error={errors.driftPct}>
            <Input mono inputMode="decimal" value={d.driftPct} suffix="% / yr" invalid={!!errors.driftPct} onChange={(e) => up("driftPct", e.target.value)} />
          </Field>
          <Field label="Volatility" error={errors.volPct}>
            <Input mono inputMode="decimal" value={d.volPct} suffix="% / yr" invalid={!!errors.volPct} onChange={(e) => up("volPct", e.target.value)} />
          </Field>
        </div>
      )}
    </>
  );
}

function ScenarioPicker({ list, error, picked, setPicked }: { list: ScenarioInfo[] | null; error: string | null; picked: ScenarioId[]; setPicked: (f: (p: ScenarioId[]) => ScenarioId[]) => void }) {
  const toggle = (id: ScenarioId) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= 10 ? p : [...p, id]));
  return (
    <section className="lab-sec">
      <div className="row">
        <h3 className="lab-h">Stress</h3>
        <span className="grow" />
        {picked.length > 0 && <button type="button" className="lab-link" onClick={() => setPicked(() => [])}>Clear {picked.length}</button>}
      </div>
      {error && !list && <span className="down t-12">{error}</span>}
      {!list && !error && <Skeleton rows={3} height={20} />}
      <div className="lab-scen">
        {(list ?? []).map((s) => {
          const at = picked.indexOf(s.id);
          return (
            <label key={s.id} className="lab-scen-row">
              <input type="checkbox" checked={at >= 0} onChange={() => toggle(s.id)} />
              <span className="lab-scen-text">
                {s.name}
                <span className="lab-scen-desc">{s.description}</span>
              </span>
              {at >= 0 && <span className="num t-12 muted" title="Order in the run">{at + 1}</span>}
            </label>
          );
        })}
      </div>
      {picked.length > 0 && <p className="dim t-12 lab-note">Spread evenly through the run, in the order picked.</p>}
    </section>
  );
}

function CostsForm({ c, set, errors }: { c: CostDraft; set: (f: (c: CostDraft) => CostDraft) => void; errors: Record<string, string> }) {
  const up = (k: keyof CostDraft) => (e: { target: { value: string } }) => set((x) => ({ ...x, [k]: e.target.value }));
  const bad = errors.cash || errors.taker || errors.maker || errors.seed;
  return (
    <details className="lab-costs" open={!!bad || undefined}>
      <summary>Capital, fees and seed</summary>
      <div className="lab-fields">
        <Field label="Capital" error={errors.cash}>
          <Input mono inputMode="decimal" prefix="$" value={c.cash} invalid={!!errors.cash} onChange={up("cash")} />
        </Field>
        <Field label="Seed" error={errors.seed}>
          <Input value={c.seed} invalid={!!errors.seed} onChange={up("seed")} />
        </Field>
        <Field label="Taker fee" error={errors.taker}>
          <Input mono inputMode="decimal" suffix="bp" value={c.taker} invalid={!!errors.taker} onChange={up("taker")} />
        </Field>
        <Field label="Maker fee" error={errors.maker}>
          <Input mono inputMode="decimal" suffix="bp" value={c.maker} invalid={!!errors.maker} onChange={up("maker")} />
        </Field>
      </div>
    </details>
  );
}

function tradeMarkers(trades: readonly SimTrade[], scen: RunResult["scenarioMarkers"], names: Map<string, string>): ChartMarker[] {
  const out: ChartMarker[] = scen.filter((m) => m.phase === "start").map((m) => ({ t: m.t, kind: "info", text: names.get(m.id) ?? m.id }));
  const labelled = new Set<number>();
  let blocked = 0;
  for (const t of trades) {
    if (!t.blockedGate || ++blocked > 150) continue;
    const n = t.blockedGate.n;
    // Label the first block per check; the rest are bare dots so dense runs stay readable.
    out.push({ t: t.t, kind: "blocked", text: labelled.has(n) ? undefined : `✕ ${checkLabel(n, t.blockedGate.name)}` });
    labelled.add(n);
  }
  return out;
}

function BacktestResults({ bt, scenarios }: { bt: Bt; scenarios: ScenarioInfo[] | null }) {
  const result = bt.s === "done" ? bt.result : null;
  const names = useMemo(() => new Map((scenarios ?? []).map((s) => [s.id, s.name])), [scenarios]);
  const markers = useMemo(() => (result ? tradeMarkers(result.trades, result.scenarioMarkers, names) : []), [result, names]);
  const dd = useMemo(() => result?.drawdown.map((p) => ({ t: p.t, v: -p.v })) ?? null, [result]);
  const cfg = bt.s === "submitting" || bt.s === "running" ? bt.cfg : null;
  const m = result?.metrics;
  const ret = pnl(m?.totalReturnPct, (v) => fmtPct(v, { sign: true }));
  const blocked = result ? Object.values(result.gateRejections).reduce((a, b) => a + (b > 0 ? b : 0), 0) : 0;
  const orders = useMemo(() => orderRows(result?.trades ?? []), [result]);
  const enforced = !!result?.config.enforceMandate;
  return (
    <>
      <Panel
        className="lab-main"
        pad={false}
        title="Equity"
        actions={
          result && (
            <div className="lab-legend">
              <span><i className="lab-sw lab-sw-eq" /> {enforced ? "With mandate" : "No mandate"}</span>
              {result.baseline && <span><i className="lab-sw lab-sw-ghost" /> Without mandate</span>}
              <span><i className="lab-sw lab-sw-dd" /> Drawdown</span>
              <span className="dim" title="Two runs with the same hash used the same price data">Price data hash <span className="mono">{result.dataHash.slice(0, 10)}</span></span>
            </div>
          )
        }
      >
        {cfg && <div className="lab-progress" role="progressbar" aria-label="Backtest running" />}
        {result && (
          <div className="lab-sum">
            <Stat size="hero" label="Return" value={ret.text} tone={ret.dir === "flat" ? undefined : ret.dir} />
            <Stat label="Max drawdown" value={fmtPct(m?.maxDrawdownPct)} />
            <Stat label="Sharpe ratio" value={fmtNum(m?.sharpe, 2)} />
            <Stat label="Orders" value={fmtNum(orders.length, 0)} sub={<>Fees <span className="num">{fmtUsd(m?.feesUsd)}</span></>} />
            <Stat label="Blocked by the mandate" value={enforced ? fmtNum(blocked, 0) : "Not enforced"} tone={!enforced ? "warn" : blocked ? "down" : undefined} sub={enforced ? `of ${fmtNum(orders.length, 0)} orders` : undefined} />
          </div>
        )}
        <div className="lab-chart-wrap">
          {result ? (
            <EquityView equity={result.equity} base={result.config.initialCashUsd} ghost={result.baseline} drawdown={dd} markers={markers} fitKey={result.runId} />
          ) : cfg ? (
            <div className="lab-chart-empty"><span className="spinner" /> <span className="muted">Replaying {cfg.data.source === "hyperliquid" ? `${cfg.data.market} ${cfg.data.interval} from Hyperliquid` : "a synthetic price path"} {cfg.enforceMandate ? "through the mandate checks" : "without the mandate"}…</span></div>
          ) : bt.s === "error" ? (
            <Empty title="The backtest failed.">{bt.error}</Empty>
          ) : (
            <Empty title="No run yet.">Set up a strategy and run a backtest to see what the mandate would have blocked.</Empty>
          )}
        </div>
      </Panel>

      {result && (
        <div className="lab-row">
          <Panel title="Metrics" pad={false}>
            <MetricsTable m={result.metrics} b={result.baselineMetrics} />
          </Panel>
          <Panel title="Blocked by check" pad={false}>
            <BlockedTable rej={result.gateRejections} enforced={enforced} />
          </Panel>
        </div>
      )}
      {result && <TradesPanel orders={orders} />}
    </>
  );
}

function MetricsTable({ m, b }: { m: Metrics; b?: Metrics }) {
  const cols: Column<MetricRow>[] = [
    { key: "label", header: "Metric", render: (r) => <span className="muted">{r.label}</span> },
    { key: "with", header: b ? "With mandate" : "This run", num: true, render: (r) => (finite(m[r.key]) ? r.fmt(m[r.key]!, r.signed) : "—") },
  ];
  if (b)
    cols.push(
      { key: "without", header: "Without", num: true, render: (r) => <span className="muted">{finite(b[r.key]) ? r.fmt(b[r.key]!, r.signed) : "—"}</span> },
      {
        key: "diff",
        header: "Difference",
        num: true,
        render: (r) => {
          const v = m[r.key];
          const w = b[r.key];
          if (!finite(v) || !finite(w)) return <span className="dim">—</span>;
          const delta = v - w;
          const same = Math.abs(delta) < 1e-9;
          return <span className={same || !r.better ? "dim" : (delta > 0) === (r.better === "up") ? "up" : "down"}>{r.fmt(same ? 0 : delta, true)}</span>;
        },
      },
    );
  const half = Math.ceil(METRICS.length / 2);
  return (
    <div className="lab-metrics-box">
      <div className="lab-metrics">
        {[METRICS.slice(0, half), METRICS.slice(half)].map((rows) => (
          <Table key={rows[0].key} columns={cols} rows={rows} rowKey={(r) => r.key} />
        ))}
      </div>
    </div>
  );
}

function BlockedTable({ rej, enforced }: { rej: Record<string, number>; enforced: boolean }) {
  const cols: Column<ReturnType<typeof gateBars>[number]>[] = [
    { key: "check", header: "Check", render: (g) => checkLabel(g.n, g.name) },
    { key: "count", header: "Orders blocked", num: true, render: (g) => fmtNum(g.count, 0) },
  ];
  return <Table columns={cols} rows={gateBars(rej)} rowKey={(g) => `${g.n}-${g.name}`} empty={<Empty title={enforced ? "Every order passed all eight checks." : "The mandate was not enforced, so no check ran."} />} />;
}

type TradeTab = "all" | "filled" | "blocked";
const TRADE_CAP = 500;
const shortTime = (t: number | undefined) => fmtDateTime(t).replace(" UTC", "");
function TradesPanel({ orders, loading }: { orders: readonly OrderRow[]; loading?: boolean }) {
  const [tab, setTab] = useState<TradeTab>("all");
  const { data: app } = useAppState();
  const blocked = orders.filter((t) => t.blockedGate);
  const filled = orders.filter((t) => t.filledAt !== undefined);
  const list = tab === "blocked" ? blocked : tab === "filled" ? filled : orders;
  const rows = list.slice(-TRADE_CAP).reverse();
  const cols: Column<OrderRow>[] = [
    { key: "t", header: "Placed (UTC)", num: true, align: "left", render: (t) => shortTime(t.t) },
    {
      key: "a",
      header: "Order",
      render: (t) => {
        const w = orderWords(t.action, (id) => venueName(app?.venues, id));
        return (
          <span title={t.action.type === "cancel" ? t.action.cloid : undefined}>
            {w.side && <><span className={w.side === "Buy" ? "up" : "down"}>{w.side}</span>, </>}
            {w.words}
          </span>
        );
      },
    },
    {
      key: "s",
      header: "Result",
      render: (t) => {
        const fill = fillState(t);
        return fill ? <Pill tone="neutral">{FILL[fill]}</Pill> : <Pill tone={RESULT[t.status]?.tone}>{RESULT[t.status]?.word ?? t.status}</Pill>;
      },
    },
    { key: "f", header: "Filled (UTC)", num: true, align: "left", render: (t) => shortTime(t.filledAt) },
    { key: "px", header: <span title="The average fill price, or the order's own price when it did not fill">Price</span>, num: true, render: (t) => fmtUsd(t.px) },
    { key: "sz", header: "Size", num: true, render: (t) => (t.size === undefined ? "—" : `${fmtNum(t.size, 4)}${t.action.type === "order" ? ` ${t.action.market}` : ""}`) },
    { key: "usd", header: "Value", num: true, render: (t) => fmtUsd(t.usd) },
    {
      key: "g",
      header: "Blocked at",
      className: "lab-reason",
      render: (t) =>
        t.blockedGate ? (
          <span title={t.blockedGate.detail}>
            <span className="down">{checkLabel(t.blockedGate.n, t.blockedGate.name)}</span> <span className="dim">{t.blockedGate.detail}</span>
          </span>
        ) : (
          <span className="dim">—</span>
        ),
    },
  ];
  return (
    <Panel
      pad={false}
      title="Orders"
      actions={<Tabs size="sm" value={tab} onChange={setTab} aria-label="Order filter" tabs={[{ id: "all", label: "All", count: orders.length }, { id: "filled", label: "Filled", count: filled.length }, { id: "blocked", label: "Blocked", count: blocked.length }]} />}
      footer={list.length > TRADE_CAP ? <span className="dim t-12">Showing the latest {TRADE_CAP} of {list.length}.</span> : undefined}
    >
      <Table columns={cols} rows={rows} rowKey={(t, i) => `${t.t}-${i}`} rowTone={(t) => (t.blockedGate ? "down" : undefined)} loading={loading} maxHeight={360} empty={<Empty title="No orders in this view." />} />
    </Panel>
  );
}

function PaperResults({ paper }: { paper: Paper }) {
  const live = paper.s === "live" || paper.s === "stopped" ? paper : null;
  const dd = useMemo(() => (live ? drawdownFromEquity(live.equity) : null), [live?.equity]);
  const m = live?.snap?.metrics;
  const last = live?.equity.at(-1)?.v;
  const base = live?.cfg.initialCashUsd ?? 0;
  const change = pnl(last === undefined ? null : last - base);
  const noMarkers = useMemo<ChartMarker[]>(() => [], []);
  const orders = useMemo(() => orderRows(live?.snap?.trades ?? []), [live?.snap]);
  return (
    <>
      <Panel
        className="lab-main"
        pad={false}
        title="Paper equity"
        actions={live && <>{paper.s === "live" ? <Pill tone="guard" dot="pulse">Live</Pill> : <Pill tone="neutral" dot>Stopped</Pill>}<span className="dim t-12 ellipsis">{live.cfg.market} · session <span className="mono">{live.id}</span></span></>}
      >
        {live && (
          <div className="lab-sum">
            <Stat size="hero" label="Equity" value={fmtUsd(last)} flashOn={last ?? null} />
            <Stat label="Profit and loss" value={change.text} tone={change.dir === "flat" ? undefined : change.dir} />
            <Stat label="Trades" value={fmtNum(m?.trades, 0)} />
            <Stat label="Max drawdown" value={fmtPct(m?.maxDrawdownPct)} />
            <Stat label="Mandate" value={live.cfg.enforceMandate ? "Enforced" : "Not enforced"} tone={live.cfg.enforceMandate ? undefined : "warn"} />
          </div>
        )}
        {live?.error && <div className="lab-warn t-12"><UntrustedText text={live.error} variant="inline" /></div>}
        <div className="lab-chart-wrap">
          {live && live.equity.length > 0 ? (
            <EquityView equity={live.equity} base={base} drawdown={dd} markers={noMarkers} fitKey={live.id} />
          ) : live ? (
            <div className="lab-chart-empty"><span className="spinner" /> <span className="muted">Warming up on live {live.cfg.market} prices. The first point can take up to a minute.</span></div>
          ) : paper.s === "starting" ? (
            <div className="lab-chart-empty"><span className="spinner" /> <span className="muted">Starting a paper session…</span></div>
          ) : paper.s === "error" ? (
            <Empty title="The paper session failed.">{paper.error}</Empty>
          ) : (
            <Empty title="No paper session.">Start one to run the strategy on live Hyperliquid prices with simulated fills and the mandate checks.</Empty>
          )}
        </div>
      </Panel>
      {m && (
        <Panel title="Metrics" pad={false}>
          <MetricsTable m={m} />
        </Panel>
      )}
      {live && <TradesPanel orders={orders} loading={paper.s === "live" && !live.snap} />}
    </>
  );
}
