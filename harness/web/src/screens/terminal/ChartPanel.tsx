import { LineSeries, LineStyle, createSeriesMarkers, type AutoscaleInfo, type IPriceLine, type ISeriesApi, type LogicalRange, type MouseEventParams, type SeriesMarker, type Time } from "lightweight-charts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApprovals } from "../../api/hooks.ts";
import type { FeedEntry } from "../../api/types.ts";
import { createPriceChart, hlCandleToBar, onThemeChange, readChartTheme, toUtc, withAlpha, type OhlcBar, type PriceChart, type PriceLineSpec } from "../../lib/charts.ts";
import { fmtAge, fmtCompact, fmtNum, fmtPct, fmtPx, fmtUsd, fmtUsdPx, tidyAmounts } from "../../lib/format.ts";
import { fetchCandles, intervalMs, useAssetCtx, useCandles, useHlStatus, useMid } from "../../lib/hl.ts";
import { useHotkeys } from "../../lib/keys.ts";
import { fundingAprPct, sameCandle, type CandleInterval } from "../../lib/hl-core.ts";
import { Button, Flash, Panel, Pill, Select, Tabs, UntrustedText, gateLabel } from "../../ui/index.ts";
import { blockingGate, chartMarkers, parseDetail, splitPinned, stopReason, stopResult } from "./feed.ts";
import { bollinger, ema, rsi, vwap, type Series } from "./indicators.ts";
import { pxDp } from "./ticket.ts";
import { useNow } from "./useNow.ts";

const INTERVALS: readonly { id: CandleInterval; label: string }[] = [
  { id: "1m", label: "1m" },
  { id: "5m", label: "5m" },
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "4h", label: "4h" },
  { id: "1d", label: "1D" },
];
type Ind = "ema" | "bb" | "vwap" | "rsi";
const IND_LABEL: Record<Ind, string> = { ema: "EMA 20/50", bb: "BB 20·2", vwap: "VWAP", rsi: "RSI 14" };

export type OrderLine = { px: number; title: string; tone: PriceLineSpec["tone"] };

// Hidden screens destroy the chart (<Activity> runs cleanups); the last view is kept here for the return.
let savedView: { key: string; bars: OhlcBar[]; range: LogicalRange | null; at: number } | null = null;

export function ChartPanel(props: {
  market: string;
  markets: readonly { name: string; inMandate: boolean }[];
  onMarket: (m: string) => void;
  interval: CandleInterval;
  onInterval: (i: CandleInterval) => void;
  feed: readonly FeedEntry[];
  bandBps: number | null;
  entry: number | null;
  liq: number | null;
  order: OrderLine | null;
  szDecimals: number | undefined;
}) {
  const { market, interval, feed, bandBps, entry, liq, order } = props;
  const boxRef = useRef<HTMLDivElement>(null);
  const legendRef = useRef<HTMLSpanElement>(null);
  const [pc, setPc] = useState<PriceChart | null>(null);
  const pcRef = useRef(pc);
  pcRef.current = pc;
  const barsRef = useRef<OhlcBar[]>([]);
  const [barsVer, setBarsVer] = useState(0);
  const [load, setLoad] = useState<{ state: "loading" | "ready" | "error"; error?: string }>({ state: "loading" });
  const [retry, setRetry] = useState(0);
  const [ind, setInd] = useState<Record<Ind, boolean>>({ ema: true, bb: false, vwap: false, rsi: false });
  const indRef = useRef(ind);
  indRef.current = ind;
  const seriesRef = useRef(new Map<string, ISeriesApi<"Line">>());
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const ctx = useAssetCtx(market);
  const oracle = ctx ? Number(ctx.oraclePx) : null;
  const dp = pxDp(oracle, props.szDecimals);

  const marks = useMemo(() => chartMarkers(feed, market), [feed, market]);
  const pinRef = oracle ? Number(oracle.toPrecision(3)) : null; // coarse, so the split does not recompute every tick
  const { pinned: priced, anchored: markers } = useMemo(() => splitPinned(marks, pinRef), [marks, pinRef]);
  const byId = useMemo(() => new Map(feed.map((e) => [String(e.id), e])), [feed]);

  const renderIndicators = (full: boolean) => {
    const bars = barsRef.current;
    if (!bars.length || seriesRef.current.size === 0) return;
    const closes = bars.map((b) => b.c);
    const on = indRef.current;
    const sets: [string, Series][] = [];
    if (on.ema) sets.push(["ema20", ema(closes, 20)], ["ema50", ema(closes, 50)]);
    if (on.bb) {
      const b = bollinger(closes, 20, 2);
      sets.push(["bbU", b.upper], ["bbM", b.mid], ["bbL", b.lower]);
    }
    if (on.vwap) sets.push(["vwap", vwap(bars)]);
    if (on.rsi) sets.push(["rsi", rsi(closes, 14)]);
    const last = bars.length - 1;
    for (const [k, s] of sets) {
      const series = seriesRef.current.get(k);
      if (!series) continue;
      if (full) series.setData(bars.flatMap((b, i) => (s[i] === null ? [] : [{ time: toUtc(b.t), value: s[i] as number }])));
      else if (s[last] !== null) series.update({ time: toUtc(bars[last].t), value: s[last] as number });
    }
  };

  const writeLegend = (b: { open: number; high: number; low: number; close: number } | null) => {
    const el = legendRef.current;
    if (!el) return;
    if (!b) {
      el.textContent = "";
      return;
    }
    const chg = b.open ? ((b.close - b.open) / b.open) * 100 : 0;
    el.dataset.dir = b.close >= b.open ? "up" : "down";
    // Non-breaking inside each field so a narrow chart wraps between fields only.
    el.textContent = `O ${fmtPx(b.open)}  H ${fmtPx(b.high)}  L ${fmtPx(b.low)}  C ${fmtPx(b.close)}  ${chg >= 0 ? "+" : ""}${fmtNum(chg, 2)}%`;
  };

  // Snapshot on market or interval change; live bars that land first are kept (they are fresher).
  useEffect(() => {
    if (!pc) return;
    const key = `${market} ${interval}`;
    let loaded = false;
    const show = (bars: OhlcBar[], range: LogicalRange | null) => {
      barsRef.current = bars;
      pc.setBars(bars);
      pc.chart.timeScale().setVisibleLogicalRange(range ?? { from: Math.max(0, bars.length - 160), to: bars.length + 6 });
      const lb = bars[bars.length - 1];
      writeLegend(lb ? { open: lb.o, high: lb.h, low: lb.l, close: lb.c } : null);
      setLoad({ state: "ready" });
      setBarsVer((v) => v + 1);
      loaded = true;
    };
    const save = () => {
      if (loaded) savedView = { key, bars: barsRef.current, range: pc.chart.timeScale().getVisibleLogicalRange(), at: Date.now() };
    };
    const view = savedView;
    savedView = null;
    // Back on the Terminal within the same candle: nothing is missing, so keep the bars; the zoom is kept either way.
    const range = view?.key === key ? view.range : null;
    if (view?.key === key && sameCandle(view.at, Date.now(), intervalMs(interval))) {
      show(view.bars, range);
      return save;
    }
    const ctrl = new AbortController();
    setLoad({ state: "loading" });
    barsRef.current = [];
    pc.setBars([]);
    fetchCandles(market, interval, 500, Date.now(), ctrl.signal).then(
      (cs) => {
        const snap = cs.map(hlCandleToBar);
        const live = barsRef.current;
        const cut = live[0]?.t ?? Number.POSITIVE_INFINITY;
        show([...snap.filter((b) => b.t < cut), ...live], range);
      },
      (e: unknown) => {
        if (!ctrl.signal.aborted) setLoad({ state: "error", error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      ctrl.abort();
      save();
    };
  }, [pc, market, interval, retry]);

  useCandles(market, interval, (c) => {
    const b = hlCandleToBar(c);
    const bars = barsRef.current;
    const last = bars[bars.length - 1];
    if (last && b.t < last.t) return;
    if (last && last.t === b.t) bars[bars.length - 1] = b;
    else bars.push(b);
    pcRef.current?.updateBar(b);
    renderIndicators(false);
  });

  // Indicator series live on the chart; pane 2 holds RSI.
  useEffect(() => {
    if (!pc) return;
    const made = new Map<string, ISeriesApi<"Line">>();
    const add = (k: string, pane = 0) => made.set(k, pc.chart.addSeries(LineSeries, { lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, pane));
    if (ind.ema) for (const k of ["ema20", "ema50"]) add(k);
    if (ind.bb) for (const k of ["bbU", "bbM", "bbL"]) add(k);
    if (ind.vwap) add("vwap");
    const guides: IPriceLine[] = [];
    if (ind.rsi) {
      const s = pc.chart.addSeries(LineSeries, { lineWidth: 1, priceLineVisible: false, lastValueVisible: true, priceFormat: { type: "price", precision: 1, minMove: 0.1 } }, 2);
      made.set("rsi", s);
      pc.chart.panes()[2]?.setStretchFactor(0.22);
      for (const v of [70, 30]) guides.push(s.createPriceLine({ price: v, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false, title: "" }));
    }
    const paint = () => {
      const t = readChartTheme();
      const color: Record<string, [string, LineStyle]> = {
        ema20: [t.info, LineStyle.Solid],
        ema50: [t.text2, LineStyle.Solid],
        bbU: [withAlpha(t.info, 0.55), LineStyle.Solid],
        bbM: [withAlpha(t.info, 0.35), LineStyle.Dotted],
        bbL: [withAlpha(t.info, 0.55), LineStyle.Solid],
        vwap: [t.text1, LineStyle.Dotted],
        rsi: [t.accent, LineStyle.Solid],
      };
      for (const [k, s] of made) s.applyOptions({ color: color[k][0], lineStyle: color[k][1] });
      for (const g of guides) g.applyOptions({ color: t.line });
    };
    paint();
    seriesRef.current = made;
    renderIndicators(true);
    const stopTheme = onThemeChange(paint);
    return () => {
      stopTheme();
      seriesRef.current = new Map();
      for (const s of made.values()) pc.chart.removeSeries(s);
      if (ind.rsi && pc.chart.panes().length > 2) pc.chart.removePane(2);
    };
  }, [pc, ind.ema, ind.bb, ind.vwap, ind.rsi]);

  useEffect(() => renderIndicators(true), [barsVer]);
  useEffect(() => pc?.setMarkers(markers), [pc, markers, barsVer]);
  // Blocked limit orders are pinned at their attempted price; autoscale keeps them in view.
  useEffect(() => {
    if (!pc) return;
    const plugin = createSeriesMarkers<Time>(pc.candles, [], { zOrder: "aboveSeries" });
    const paint = () => {
      const bars = barsRef.current;
      const color = readChartTheme().down;
      const out: SeriesMarker<Time>[] = [];
      for (const m of priced) {
        const i = bars.findLastIndex((b) => b.t <= m.t);
        if (i >= 0) out.push({ time: toUtc(bars[i].t), position: "atPriceMiddle", price: m.price!, shape: "circle", color, text: m.text, id: m.id, size: 1.4 });
      }
      plugin.setMarkers(out.sort((a, b) => (a.time as number) - (b.time as number)));
    };
    paint();
    const stopTheme = onThemeChange(paint);
    return () => {
      stopTheme();
      plugin.detach();
    };
  }, [pc, priced, barsVer]);
  useEffect(() => pc?.setMandateBand(oracle && bandBps ? { center: oracle, bps: bandBps } : null), [pc, oracle, bandBps]);
  // Autoscale always shows the band edges and every pinned ✕, so the boundary and what crossed it stay on screen.
  useEffect(() => {
    if (!pc) return;
    const extra = [...(oracle && bandBps ? [oracle * (1 + bandBps / 1e4), oracle * (1 - bandBps / 1e4)] : []), ...priced.map((m) => m.price!)];
    pc.candles.applyOptions({
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const r = base();
        if (!r?.priceRange || !extra.length) return r;
        return { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, ...extra), maxValue: Math.max(r.priceRange.maxValue, ...extra) } };
      },
    });
  }, [pc, oracle, bandBps, priced]);
  useEffect(() => pc?.setLiquidation(liq), [pc, liq]);
  useEffect(() => {
    const lines: PriceLineSpec[] = [];
    if (entry) lines.push({ price: entry, tone: "text1", style: "dashed" }); // named in the legend: a title would sit on the candles
    if (order) lines.push({ price: order.px, title: order.title, tone: order.tone, style: "solid", width: 2 });
    pc?.setLines(lines);
  }, [pc, entry, order?.px, order?.title, order?.tone]);

  useEffect(() => {
    if (!pc) return;
    const onMove = (p: MouseEventParams<Time>) => {
      const d = p.seriesData.get(pc.candles);
      const lb = barsRef.current[barsRef.current.length - 1];
      writeLegend(d && "open" in d ? d : lb ? { open: lb.o, high: lb.h, low: lb.l, close: lb.c } : null);
      const id = p.hoveredInfo?.objectId;
      setHover(typeof id === "string" && p.point ? { id, x: p.point.x, y: p.point.y } : null);
    };
    pc.chart.subscribeCrosshairMove(onMove);
    return () => pc.chart.unsubscribeCrosshairMove(onMove);
  }, [pc]);

  // Declared last on purpose: React runs effect cleanups in declaration order, so the chart is removed after the effects that use it.
  useEffect(() => {
    const c = createPriceChart(boxRef.current!);
    setPc(c);
    return () => {
      setPc(null);
      c.destroy();
    };
  }, []);

  const hovered = hover ? byId.get(hover.id) : undefined;
  return (
    <Panel pad={false} className="tm-chart">
      <ChartHeader {...props} />
      <div className="tm-toolbar">
        <Tabs tabs={INTERVALS} value={interval} onChange={props.onInterval} size="sm" aria-label="Interval" />
        <span className="tm-sep" />
        <div className="tm-inds" role="group" aria-label="Indicators">
          {(Object.keys(IND_LABEL) as Ind[]).map((k) => (
            <button key={k} type="button" className="tm-chip" aria-pressed={ind[k]} onClick={() => setInd((s) => ({ ...s, [k]: !s[k] }))}>
              {IND_LABEL[k]}
            </button>
          ))}
        </div>
      </div>
      <div className="tm-chartbox">
        <div ref={boxRef} className="tm-chartcanvas" />
        <div className="tm-ohlc num">
          <span ref={legendRef} className="tm-legend" />
          {bandBps !== null && oracle !== null && (
            <span className="tm-band" title={`Mandate price band: oracle ${fmtUsdPx(ctx?.oraclePx, dp)} ± ${bandBps} bps. Orders priced outside it are blocked by the Risk check.`}>
              Mandate band ±{bandBps} bps
            </span>
          )}
          {entry !== null && (
            <span className="tm-band" title="Average entry price of your open position, drawn as the dashed line">
              Entry {fmtUsdPx(entry, dp)}
            </span>
          )}
        </div>
        {load.state === "loading" && <div className="tm-chart-overlay"><span className="spinner" /> Loading {market} {interval} candles…</div>}
        {load.state === "error" && (
          <div className="tm-chart-overlay tm-chart-error">
            <span>Could not load candles: {load.error}</span>
            <Button size="sm" onClick={() => setRetry((r) => r + 1)}>
              Retry
            </Button>
          </div>
        )}
        {hovered && hover && <MarkerTip entry={hovered} x={hover.x > (boxRef.current?.clientWidth ?? 0) - 330 ? hover.x - 314 : hover.x + 14} y={hover.y} />}
      </div>
    </Panel>
  );
}

function ChartHeader({ market, markets, onMarket, szDecimals }: { market: string; markets: readonly { name: string; inMandate: boolean }[]; onMarket: (m: string) => void; szDecimals: number | undefined }) {
  const ctx = useAssetCtx(market);
  const mid = useMid(market);
  const hl = useHlStatus();
  const now = useNow(1000);
  const mark = ctx ? Number(ctx.markPx) : null;
  const prev = ctx ? Number(ctx.prevDayPx) : null;
  const last = mid ?? mark;
  const chg = last !== null && prev ? ((last - prev) / prev) * 100 : null;
  const funding = ctx ? Number(ctx.funding) : null;
  const oi = ctx && mark ? Number(ctx.openInterest) * mark : null;
  const age = hl.lastMessageAt ? now - hl.lastMessageAt : null;
  const inMandate = markets.find((m) => m.name === market)?.inMandate;
  const healthy = hl.state === "open" && !(age !== null && age >= 5000);
  const dp = pxDp(mark, szDecimals);
  useHotkeys({ "/": () => document.getElementById("tm-market")?.focus() });
  return (
    <div className="tm-head">
      <div className="tm-sym">
        <Select id="tm-market" aria-label="Market (/)" value={market} onChange={(e) => onMarket(e.target.value)} className="tm-marketsel">
          <optgroup label="In the mandate">
            {markets.filter((m) => m.inMandate).map((m) => (
              <option key={m.name} value={m.name}>{m.name}-PERP</option>
            ))}
          </optgroup>
          <optgroup label="All Hyperliquid perps">
            {markets.filter((m) => !m.inMandate).map((m) => (
              <option key={m.name} value={m.name}>{m.name}-PERP</option>
            ))}
          </optgroup>
        </Select>
        {inMandate === false && (
          <Pill tone="warn" dot title="The mandate does not list this market, so orders on it are blocked by the Policy check">
            Not in the mandate
          </Pill>
        )}
        {healthy ? (
          <span className="sr-only">Market data live</span>
        ) : (
          <span className="tm-feedstate warn" title={hl.error ?? "Hyperliquid mainnet public feed"}>
            <span className="dot" />
            {hl.state === "open" ? `Market data ${fmtAge(age ?? 0)} old` : `Market data ${hl.state}`}
          </span>
        )}
      </div>
      <div className="tm-last">
        <Flash value={last}>
          <span className={`num tm-lastpx ${chg === null ? "" : chg >= 0 ? "up" : "down"}`}>{fmtPx(last)}</span>
        </Flash>
        <span className={`num t-12 ${chg === null ? "dim" : chg >= 0 ? "up" : "down"}`}>
          {chg === null ? "—" : fmtPct(chg, { sign: true })}
          <span className="dim"> 24h</span>
        </span>
      </div>
      <dl className="tm-stats">
        <Stat2 k="Mark" v={fmtUsdPx(ctx?.markPx, dp)} />
        <Stat2 k="Oracle" v={fmtUsdPx(ctx?.oraclePx, dp)} />
        <Stat2 k="Funding (1h / yearly)" v={funding === null ? "—" : `${fmtNum(funding * 100, 4)}% / ${fmtPct(fundingAprPct(funding), { dp: 1 })}`} tone={funding === null ? undefined : funding >= 0 ? "up" : "down"} title="Hourly funding rate; the yearly figure is simple (× 8760)" />
        <Stat2 k="Open interest" v={oi === null ? "—" : fmtUsd(oi, { compact: true })} />
        <Stat2 k="24h volume" v={ctx ? `$${fmtCompact(Number(ctx.dayNtlVlm))}` : "—"} />
      </dl>
    </div>
  );
}

function Stat2({ k, v, tone, title }: { k: string; v: string; tone?: "up" | "down"; title?: string }) {
  return (
    <div className="tm-stat" title={title}>
      <dt className="label">{k}</dt>
      <dd className={`num ${tone ?? ""}`}>{v}</dd>
    </div>
  );
}

function MarkerTip({ entry, x, y }: { entry: FeedEntry; x: number; y: number }) {
  const d = parseDetail(entry.detail);
  const g = blockingGate(entry, d.gates);
  const blocked = entry.status === "rejected";
  const approvals = useApprovals();
  const held = entry.status === "needs-approval" ? stopResult(entry, approvals.data, Date.now()) : null;
  const reason = stopReason(entry);
  return (
    <div className={`tm-tip ${blocked ? "tm-tip-down" : ""}`} style={{ left: Math.max(8, x), top: Math.max(8, y - 12) }} role="tooltip">
      <div className="row t-12">
        <Pill tone={blocked ? "down" : entry.status === "executed" ? "guard" : (held?.tone ?? "neutral")}>{blocked ? (g ? `Blocked at ${gateLabel(g)}` : "Blocked") : entry.status === "executed" ? "Executed" : (held?.text ?? entry.status)}</Pill>
        <span className="dim num">{entry.time.slice(11, 19)} UTC</span>
      </div>
      <UntrustedText text={entry.summary} variant="inline" />
      <div className="t-12 muted">
        By <UntrustedText text={entry.actor} variant="inline" />
      </div>
      {reason && <UntrustedText text={tidyAmounts(reason)} variant="inline" className="t-12" maxChars={240} />}
      {d.nearest && <div className="t-12 muted">Nearest allowed: <UntrustedText text={d.nearest} variant="inline" /></div>}
    </div>
  );
}
