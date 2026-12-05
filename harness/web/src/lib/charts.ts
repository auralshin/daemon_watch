// Lightweight Charts helpers: themed price chart (candles, volume, markers, mandate band, liquidation)
// and an equity chart (baseline, ghost, drawdown). Chart colours must be literals, so they are read
// from the CSS tokens and re-applied when the theme or PnL mode changes.
import {
  BaselineSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  createTextWatermark,
  type DeepPartial,
  type ChartOptions,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type ITextWatermarkPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { fmtUsdPx } from "./format.ts";
import type { HlCandle } from "./hl-core.ts";

export type Tone = "up" | "down" | "guard" | "accent" | "warn" | "info" | "text0" | "text1" | "text2";
export type ChartTheme = Record<Tone, string> & { bg: string; grid: string; crosshair: string; line: string };

export function readChartTheme(): ChartTheme {
  const s = getComputedStyle(document.documentElement);
  const v = (n: string) => s.getPropertyValue(`--${n}`).trim();
  return {
    bg: v("bg1"), grid: v("hairline"), crosshair: v("line-strong"), line: v("line"),
    up: v("up"), down: v("down"), guard: v("guard"), accent: v("accent"), warn: v("warn"), info: v("info"),
    text0: v("text0"), text1: v("text1"), text2: v("text2"),
  };
}

/** #rrggbb + alpha → rgba(); other colour strings are returned unchanged. */
export function withAlpha(color: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export function themedChartOptions(t: ChartTheme): DeepPartial<ChartOptions> {
  return {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: "transparent" },
      textColor: t.text2,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim() || "sans-serif",
      fontSize: 11,
      attributionLogo: true, // licence: TradingView attribution link stays visible
      panes: { separatorColor: t.line, separatorHoverColor: withAlpha(t.accent, 0.3) },
    },
    grid: { vertLines: { color: t.grid }, horzLines: { color: t.grid } },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: t.crosshair, style: LineStyle.Dashed, labelBackgroundColor: t.crosshair },
      horzLine: { color: t.crosshair, style: LineStyle.Dashed, labelBackgroundColor: t.crosshair },
    },
    rightPriceScale: { borderColor: t.line },
    timeScale: { borderColor: t.line, timeVisible: true, secondsVisible: false },
  };
}

/** Calls `cb` when data-theme, data-pnl or the OS colour scheme changes. */
export function onThemeChange(cb: () => void): () => void {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-pnl"] });
  const mq = matchMedia("(prefers-color-scheme: light)");
  mq.addEventListener("change", cb);
  return () => {
    mo.disconnect();
    mq.removeEventListener("change", cb);
  };
}

export const toUtc = (ms: number): UTCTimestamp => Math.floor(ms / 1000) as UTCTimestamp;

export type OhlcBar = { t: number; o: number; h: number; l: number; c: number; v?: number };
export const hlCandleToBar = (c: HlCandle): OhlcBar => ({ t: c.t, o: +c.o, h: +c.h, l: +c.l, c: +c.c, v: +c.v });

/** Sorts by time and keeps the last point per second (charts need strictly ascending times). */
export function toLineData(points: { t: number; v: number }[]): { time: UTCTimestamp; value: number }[] {
  const out: { time: UTCTimestamp; value: number }[] = [];
  for (const p of [...points].sort((a, b) => a.t - b.t)) {
    if (!Number.isFinite(p.v)) continue;
    const time = toUtc(p.t);
    if (out.length && out[out.length - 1].time === time) out[out.length - 1].value = p.v;
    else out.push({ time, value: p.v });
  }
  return out;
}

export type ChartMarker = {
  /** Milliseconds; snapped to the bar open at or before it. */
  t: number;
  kind: "buy" | "sell" | "blocked" | "info";
  text?: string;
  /** e.g. the feed id, so a hover can map back to the gate reason. */
  id?: string;
};
export type PriceLineSpec = { price: number; title?: string; tone: Tone; style?: "solid" | "dotted" | "dashed"; width?: 1 | 2 };

export type PriceChart = {
  chart: IChartApi;
  candles: ISeriesApi<"Candlestick">;
  volume: ISeriesApi<"Histogram"> | null;
  setBars(bars: OhlcBar[]): void;
  updateBar(bar: OhlcBar): void;
  setMarkers(markers: ChartMarker[]): void;
  /** Replaces the free price lines (entry, TP, SL...). */
  setLines(lines: PriceLineSpec[]): void;
  /** Two guard-coloured dotted lines at center × (1 ± bps/1e4): the mandate's allowed price band. */
  setMandateBand(band: { center: number; bps: number; label?: string } | null): void;
  setLiquidation(px: number | null): void;
  setWatermark(text: string | null): void;
  fit(): void;
  destroy(): void;
};

const STYLE = { solid: LineStyle.Solid, dotted: LineStyle.Dotted, dashed: LineStyle.Dashed } as const;

export function createPriceChart(container: HTMLElement, opts: { volume?: boolean; watermark?: string } = {}): PriceChart {
  let t = readChartTheme();
  const chart = createChart(container, themedChartOptions(t));
  const candles = chart.addSeries(CandlestickSeries, { borderVisible: false, priceLineStyle: LineStyle.Dotted, priceFormat: { type: "custom", minMove: 0.01, formatter: (p: number) => fmtUsdPx(p, 2) } });
  const volume = opts.volume === false ? null : chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceLineVisible: false, lastValueVisible: false }, 1);
  if (volume) chart.panes()[1]?.setStretchFactor(0.2);
  const markers: ISeriesMarkersPluginApi<Time> = createSeriesMarkers(candles, []);
  let bars: OhlcBar[] = [];
  let markerSpecs: ChartMarker[] = [];
  let lineSpecs: PriceLineSpec[] = [];
  let lines: IPriceLine[] = [];
  let band: { center: number; bps: number; label?: string } | null = null;
  let liq: number | null = null;
  let guides: IPriceLine[] = [];
  let watermarkText: string | null = opts.watermark ?? null;
  let watermark: ITextWatermarkPluginApi<Time> | null = null;

  const toneColor = (tone: Tone) => t[tone];
  const volColor = (b: OhlcBar) => withAlpha(b.c >= b.o ? t.up : t.down, 0.35);
  const styleSeries = () => {
    candles.applyOptions({ upColor: t.up, downColor: t.down, wickUpColor: t.up, wickDownColor: t.down });
  };
  const snap = (ms: number): UTCTimestamp | null => {
    let lo = 0;
    let hi = bars.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].t <= ms) (hit = mid), (lo = mid + 1);
      else hi = mid - 1;
    }
    return hit < 0 ? null : toUtc(bars[hit].t);
  };
  const renderMarkers = () => {
    const out: SeriesMarker<Time>[] = [];
    for (const m of markerSpecs) {
      const time = snap(m.t);
      if (time === null) continue;
      const base = { time, id: m.id, text: m.text };
      if (m.kind === "buy") out.push({ ...base, position: "belowBar", shape: "arrowUp", color: t.up });
      else if (m.kind === "sell") out.push({ ...base, position: "aboveBar", shape: "arrowDown", color: t.down });
      else if (m.kind === "blocked") out.push({ ...base, position: "aboveBar", shape: "circle", color: t.down });
      else out.push({ ...base, position: "inBar", shape: "square", color: t.info });
    }
    markers.setMarkers(out.sort((a, b) => (a.time as number) - (b.time as number)));
  };
  const renderLines = () => {
    for (const l of lines) candles.removePriceLine(l);
    lines = lineSpecs.map((s) =>
      candles.createPriceLine({ price: s.price, color: toneColor(s.tone), lineWidth: s.width ?? 1, lineStyle: STYLE[s.style ?? "dashed"], axisLabelVisible: true, title: s.title ?? "" }),
    );
  };
  const renderGuides = () => {
    for (const l of guides) candles.removePriceLine(l);
    guides = [];
    if (band && band.center > 0) {
      const d = band.bps / 1e4;
      const title = band.label ?? "";
      // No in-plot title unless the caller names the band: the legend already does, and titles cover the candles.
      for (const sign of [1, -1])
        guides.push(candles.createPriceLine({ price: band.center * (1 + sign * d), color: t.text2, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: sign > 0 ? title : "", axisLabelColor: t.crosshair, axisLabelTextColor: t.text0 }));
    }
    if (liq !== null && liq > 0) guides.push(candles.createPriceLine({ price: liq, color: t.down, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "Liquidation" }));
  };
  const renderWatermark = () => {
    watermark?.detach();
    watermark = null;
    const pane = chart.panes()[0];
    if (watermarkText && pane)
      watermark = createTextWatermark(pane, { horzAlign: "center", vertAlign: "center", lines: [{ text: watermarkText, color: withAlpha(t.text2, 0.18), fontSize: 44, fontStyle: "600" }] });
  };

  styleSeries();
  renderWatermark();
  const stopTheme = onThemeChange(() => {
    t = readChartTheme();
    chart.applyOptions(themedChartOptions(t));
    styleSeries();
    volume?.setData(bars.map((b) => ({ time: toUtc(b.t), value: b.v ?? 0, color: volColor(b) })));
    renderMarkers();
    renderLines();
    renderGuides();
    renderWatermark();
  });

  return {
    chart,
    candles,
    volume,
    setBars(next) {
      bars = [...next].sort((a, b) => a.t - b.t);
      candles.setData(bars.map((b) => ({ time: toUtc(b.t), open: b.o, high: b.h, low: b.l, close: b.c })));
      volume?.setData(bars.map((b) => ({ time: toUtc(b.t), value: b.v ?? 0, color: volColor(b) })));
      renderMarkers();
    },
    updateBar(b) {
      const last = bars[bars.length - 1];
      if (last && b.t < last.t) return;
      if (last && last.t === b.t) bars[bars.length - 1] = b;
      else bars.push(b);
      candles.update({ time: toUtc(b.t), open: b.o, high: b.h, low: b.l, close: b.c });
      volume?.update({ time: toUtc(b.t), value: b.v ?? 0, color: volColor(b) });
    },
    setMarkers(m) {
      markerSpecs = m;
      renderMarkers();
    },
    setLines(l) {
      lineSpecs = l;
      renderLines();
    },
    setMandateBand(b) {
      band = b;
      renderGuides();
    },
    setLiquidation(px) {
      liq = px;
      renderGuides();
    },
    setWatermark(text) {
      watermarkText = text;
      renderWatermark();
    },
    fit: () => chart.timeScale().fitContent(),
    destroy() {
      stopTheme();
      chart.remove();
    },
  };
}

export type EquityChart = {
  chart: IChartApi;
  /** Green above `base`, red below. */
  setEquity(points: { t: number; v: number }[], base?: number): void;
  /** Dotted comparison curve (the same run without the mandate, or buy-and-hold). */
  setGhost(points: { t: number; v: number }[] | null): void;
  /** Drawdown in percent (≤ 0), drawn in a lower pane. */
  setDrawdown(points: { t: number; v: number }[] | null): void;
  setMarkers(markers: ChartMarker[]): void;
  setWatermark(text: string | null): void;
  fit(): void;
  destroy(): void;
};

export function createEquityChart(container: HTMLElement, opts: { base?: number; watermark?: string } = {}): EquityChart {
  let t = readChartTheme();
  const chart = createChart(container, themedChartOptions(t));
  let base = opts.base ?? 0;
  // Whole dollars once the account is large enough that cents only add noise to the axis.
  const usd = (p: number) => fmtUsdPx(p, Math.abs(base) >= 10_000 ? 0 : 2);
  const equity = chart.addSeries(BaselineSeries, { baseValue: { type: "price", price: base }, lineWidth: 2, priceLineVisible: false, priceFormat: { type: "custom", minMove: 0.01, formatter: usd } });
  const ghost = chart.addSeries(LineSeries, { lineWidth: 1, lineStyle: LineStyle.Dotted, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
  let dd: ISeriesApi<"Baseline"> | null = null;
  let ddData: { t: number; v: number }[] | null = null;
  let eqData: { t: number; v: number }[] = [];
  const markers = createSeriesMarkers(equity, []);
  let markerSpecs: ChartMarker[] = [];
  let watermarkText = opts.watermark ?? null;
  let watermark: ITextWatermarkPluginApi<Time> | null = null;

  const style = () => {
    equity.applyOptions({
      baseValue: { type: "price", price: base },
      // One colour, matching the legend swatch, and no fill.
      topLineColor: t.guard, topFillColor1: "transparent", topFillColor2: "transparent",
      bottomLineColor: t.guard, bottomFillColor1: "transparent", bottomFillColor2: "transparent",
    });
    ghost.applyOptions({ color: t.text2 });
    const tint = withAlpha(t.down, 0.12);
    dd?.applyOptions({ topLineColor: t.down, bottomLineColor: t.down, topFillColor1: tint, topFillColor2: tint, bottomFillColor1: tint, bottomFillColor2: tint, lineWidth: 1 });
  };
  const renderMarkers = () => {
    const pts = [...eqData].sort((a, b) => a.t - b.t);
    const out: SeriesMarker<Time>[] = [];
    for (const m of markerSpecs) {
      let hit = -1;
      for (let i = 0; i < pts.length && pts[i].t <= m.t; i++) hit = i;
      if (hit < 0) continue;
      const color = m.kind === "buy" ? t.up : m.kind === "info" ? t.info : t.down;
      const shape = m.kind === "buy" ? "arrowUp" : m.kind === "sell" ? "arrowDown" : "circle";
      const mark = { time: toUtc(pts[hit].t), shape, color, text: m.text, id: m.id } as const;
      if (m.kind === "buy" || !m.text) {
        out.push({ ...mark, position: m.kind === "buy" ? "belowBar" : "aboveBar" });
        continue;
      }
      // A label sits on the highest equity under its own width (about 7 px a character with the run fitted), so the line never crosses it.
      const half = Math.ceil(((m.text.length * 7) / 2 / Math.max(container.clientWidth, 1)) * pts.length);
      out.push({ ...mark, position: "atPriceTop", price: Math.max(...pts.slice(Math.max(0, hit - half), hit + half + 1).map((p) => p.v)) });
    }
    markers.setMarkers(out.sort((a, b) => (a.time as number) - (b.time as number)));
  };
  const renderWatermark = () => {
    watermark?.detach();
    watermark = null;
    const pane = chart.panes()[0];
    if (watermarkText && pane) watermark = createTextWatermark(pane, { horzAlign: "center", vertAlign: "center", lines: [{ text: watermarkText, color: withAlpha(t.text2, 0.18), fontSize: 44, fontStyle: "600" }] });
  };
  style();
  renderWatermark();
  const stopTheme = onThemeChange(() => {
    t = readChartTheme();
    chart.applyOptions(themedChartOptions(t));
    style();
    renderMarkers();
    renderWatermark();
  });

  return {
    chart,
    setEquity(points, b) {
      if (b !== undefined) base = b;
      eqData = points;
      style();
      equity.setData(toLineData(points));
      renderMarkers();
    },
    setGhost(points) {
      ghost.setData(points ? toLineData(points) : []);
    },
    setDrawdown(points) {
      ddData = points;
      if (!ddData) {
        if (dd) chart.removeSeries(dd);
        dd = null;
        return;
      }
      if (!dd) {
        // The fill hangs from zero, and the bottom margin is left empty for the TradingView logo.
        dd = chart.addSeries(BaselineSeries, { baseValue: { type: "price", price: 0 }, priceLineVisible: false, lastValueVisible: true, priceFormat: { type: "percent" } }, 1);
        dd.priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: 0.35 }, entireTextOnly: true });
        chart.panes()[1]?.setStretchFactor(1);
        style();
      }
      dd.setData(toLineData(ddData));
    },
    setMarkers(m) {
      markerSpecs = m;
      renderMarkers();
    },
    setWatermark(text) {
      watermarkText = text;
      renderWatermark();
    },
    fit: () => chart.timeScale().fitContent(),
    destroy() {
      stopTheme();
      chart.remove();
    },
  };
}
