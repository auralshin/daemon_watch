// Black-Scholes calculator (server-priced) plus the cost of protective puts on the live book's long exposure.
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api/client.ts";
import { usePortfolio } from "../../api/hooks.ts";
import type { Greeks } from "../../api/types.ts";
import { fmtNum, fmtPct, fmtPx, fmtUsd } from "../../lib/format.ts";
import { useMid } from "../../lib/hl.ts";
import { Empty, Field, Input, Panel, Skeleton, Stat, Tabs } from "../../ui/index.ts";
import { DEFAULT_BS, hedgeCost, parseBs, parseNumber, type BsDraft } from "./form.ts";

type Asset = "ETH" | "BTC";
type Priced = { key: string; main: Greeks; put: Greeks; hedgeK: number } | { key: string; error: string };

/** The live mid moves every tick; sampling it keeps the calculator from refetching on each print. A new key resamples at once. */
function useSampled(v: number | null, ms: number, key: string): number | null {
  const latest = useRef({ key, v });
  latest.current = { key, v };
  const [s, setS] = useState({ key, v });
  useEffect(() => {
    if (s.key !== key || (s.v === null && v !== null)) setS({ key, v });
  }, [s, key, v]);
  useEffect(() => {
    const t = setInterval(() => setS(latest.current), ms);
    return () => clearInterval(t);
  }, [ms]);
  return s.key === key ? s.v : v;
}

export function BlackScholesPanel() {
  const [asset, setAsset] = useState<Asset>("ETH");
  const live = useSampled(useMid(asset), 5000, asset);
  const pf = usePortfolio();
  const exposure = pf.data?.exposure.find((r) => r.asset === asset)?.netUsd ?? null;
  const [d, setD] = useState<BsDraft>(DEFAULT_BS);
  const [strikePct, setStrikePct] = useState("90");
  const set = (k: keyof BsDraft) => (e: { target: { value: string } }) => setD((x) => ({ ...x, [k]: e.target.value }));

  const parsed = parseBs(d, live);
  const pct = parseNumber(strikePct);
  const pctOk = pct !== undefined && pct > 0 && pct <= 200;
  const key = parsed.ok && pctOk ? JSON.stringify([parsed.value, pct]) : null;
  // Same key means same inputs, so the request object only changes when an input does.
  const req = useMemo(() => (key && parsed.ok && pctOk ? { key, p: parsed.value, k: pct } : null), [key]);
  const [priced, setPriced] = useState<Priced | null>(null);
  useEffect(() => {
    if (!req) return;
    const { key, p, k } = req;
    const hedgeK = (p.S * k) / 100;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      Promise.all([api.blackScholes(p, ctrl.signal), api.blackScholes({ ...p, K: hedgeK, type: "put" }, ctrl.signal)]).then(
        ([main, put]) => setPriced({ key, main, put, hedgeK }),
        (e) => !ctrl.signal.aborted && setPriced({ key, error: e instanceof Error ? e.message : String(e) }),
      );
    }, 250);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [req]);

  const cur = priced && priced.key === key ? priced : null;
  const ok = cur && "main" in cur ? cur : null;
  const inp = parsed.ok ? parsed.value : null;
  const intrinsic = inp ? Math.max(0, inp.type === "call" ? inp.S - inp.K : inp.K - inp.S) : null;
  const hedge = ok && inp ? hedgeCost(exposure, inp.S, ok.hedgeK, ok.put) : null;

  return (
    <Panel
      className="lab-bs"
      title="Option pricing"
      actions={
        <>
          <span className="dim t-12" title="Live Hyperliquid mid price, sampled every 5 s">{asset} <span className="num">{fmtPx(live)}</span></span>
          <Tabs size="sm" variant="segmented" value={asset} onChange={setAsset} aria-label="Underlying" tabs={[{ id: "ETH", label: "ETH" }, { id: "BTC", label: "BTC" }]} />
        </>
      }
    >
      <div className="lab-bs-grid">
        <div className="lab-bs-form">
          <Tabs variant="segmented" value={d.type} onChange={(type) => setD((x) => ({ ...x, type }))} aria-label="Option type" tabs={[{ id: "call", label: "Call" }, { id: "put", label: "Put" }]} />
          <div className="lab-fields">
            <Field label="Spot price" error={!parsed.ok ? parsed.errors.spot : undefined}>
              <Input mono inputMode="decimal" value={d.spot} placeholder={live ? `Live ${fmtPx(live)}` : "Live"} onChange={set("spot")} />
            </Field>
            <Field label="Strike price" error={!parsed.ok ? parsed.errors.strike : undefined}>
              <Input mono inputMode="decimal" value={d.strike} placeholder="At the money" onChange={set("strike")} />
            </Field>
            <Field label="Expiry" error={!parsed.ok ? parsed.errors.days : undefined}>
              <Input mono inputMode="decimal" value={d.days} suffix="days" onChange={set("days")} />
            </Field>
            <Field label="Volatility" error={!parsed.ok ? parsed.errors.volPct : undefined}>
              <Input mono inputMode="decimal" value={d.volPct} suffix="% / yr" onChange={set("volPct")} />
            </Field>
            <Field label="Interest rate" error={!parsed.ok ? parsed.errors.ratePct : undefined}>
              <Input mono inputMode="decimal" value={d.ratePct} suffix="% / yr" onChange={set("ratePct")} />
            </Field>
            <Field label="Hedge strike" error={pctOk ? undefined : "1 to 200 % of spot"}>
              <Input mono inputMode="decimal" value={strikePct} suffix="% of spot" onChange={(e) => setStrikePct(e.target.value)} />
            </Field>
          </div>
        </div>

        <div className="lab-bs-out">
          {cur && "error" in cur && <Empty title="Pricing failed.">{cur.error}</Empty>}
          {!cur && key && <Skeleton rows={4} height={22} />}
          {!key && <Empty title="Fill in the inputs.">Spot and strike use the live price when left blank.</Empty>}
          {ok && inp && (
            <>
              <div className="lab-pairs">
                <Stat size="lg" label={`${inp.type === "call" ? "Call" : "Put"} price (Black-Scholes)`} value={fmtUsd(ok.main.price)} />
                <Stat label="Intrinsic value" value={fmtUsd(intrinsic)} />
                <Stat label="Time value" value={fmtUsd(intrinsic === null ? null : ok.main.price - intrinsic)} />
                <Stat label="Spot / strike" value={fmtNum(inp.S / inp.K, 3)} />
              </div>
              <div className="lab-pairs">
                <Stat size="sm" label="Delta" value={fmtNum(ok.main.delta, 3)} />
                <Stat size="sm" label="Gamma" value={fmtNum(ok.main.gamma, 5)} />
                <Stat size="sm" label="Vega per volatility point" value={fmtUsd(ok.main.vega / 100)} />
                <Stat size="sm" label="Theta per day" value={fmtUsd(ok.main.theta)} />
                <Stat size="sm" label="Rho per 1% rate" value={fmtUsd(ok.main.rho / 100)} />
              </div>
              <section className="lab-hedge">
                <div className="row">
                  <h3 className="lab-h">Protective put on the {asset} position</h3>
                  <span className="grow" />
                  <span className="dim t-12">Strike <span className="num">{fmtPx(ok.hedgeK)}</span> · <span className="num">{fmtUsd(ok.put.price)}</span> per put</span>
                </div>
                {pf.error && !pf.data ? (
                  <span className="dim t-12">Could not load the portfolio: {pf.error}</span>
                ) : !pf.data ? (
                  <Skeleton rows={1} height={18} />
                ) : hedge ? (
                  <div className="lab-pairs">
                    <Stat size="sm" label="Long exposure" value={fmtUsd(exposure, { compact: true })} />
                    <Stat size="sm" label="Puts needed" value={`${fmtNum(hedge.units, 4)} ${asset}`} />
                    <Stat size="sm" label="Cost" value={<>{fmtUsd(hedge.costUsd)} <span className="dim">({fmtPct(hedge.costPct)})</span></>} />
                    <Stat size="sm" label="Max loss at expiry" value={fmtUsd(hedge.maxLossUsd)} />
                    <Stat size="sm" label="Hedge delta" value={`${fmtNum(hedge.hedgeDelta, 4)} ${asset}`} />
                  </div>
                ) : (
                  <span className="dim t-12">{exposure === null ? `No ${asset} position` : `No long ${asset} position (${fmtUsd(exposure)} net)`}, so there is nothing to protect.</span>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </Panel>
  );
}
