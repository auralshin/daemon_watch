import { useEffect, useRef } from "react";
import { createEquityChart, type ChartMarker, type EquityChart } from "../../lib/charts.ts";

type Pt = { t: number; v: number };
export type EquityViewProps = {
  equity: readonly Pt[];
  base: number;
  ghost?: readonly Pt[] | null;
  /** Percent, ≤ 0. */
  drawdown?: readonly Pt[] | null;
  markers: ChartMarker[];
  /** Fit the time scale only when this changes (a new run), so live updates keep the user's zoom. */
  fitKey: string;
};

/** Created in an effect so a hidden Activity tears it down and the next show rebuilds it with the current data. */
export function EquityView({ equity, base, ghost, drawdown, markers, fitKey }: EquityViewProps) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<EquityChart | null>(null);
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    if (!el.current) return;
    const c = createEquityChart(el.current, { base });
    // The default 0.5 px minimum bar spacing stops fit() from showing runs longer than ~2 bars per pixel.
    c.chart.applyOptions({ timeScale: { minBarSpacing: 0.01 } });
    chart.current = c;
    fitted.current = null;
    return () => {
      c.destroy();
      chart.current = null;
    };
  }, []);
  useEffect(() => {
    const c = chart.current;
    if (!c) return;
    c.setEquity([...equity], base);
    c.setGhost(ghost?.length ? [...ghost] : null);
    c.setDrawdown(drawdown?.length ? [...drawdown] : null);
    c.setMarkers(markers);
    if (fitted.current !== fitKey && equity.length > 1) {
      c.fit();
      fitted.current = fitKey;
    }
  }, [equity, base, ghost, drawdown, markers, fitKey]);
  return <div ref={el} className="lab-chart" />;
}
