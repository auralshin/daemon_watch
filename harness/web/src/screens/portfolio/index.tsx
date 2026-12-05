import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAppState, usePortfolio } from "../../api/hooks.ts";
import { onStream } from "../../api/stream.ts";
import type { AppState, MandateView, Portfolio, VenueInfo, VenueSnapshot } from "../../api/types.ts";
import { explorerLink, fmtAge, fmtDecimal, fmtHash, fmtHf, fmtLev, fmtNum, fmtPct, fmtTime, fmtUsd, fmtUsdPx, pnl, utilTone } from "../../lib/format.ts";
import { fundingAprPct } from "../../lib/hl-core.ts";
import { useAssetCtx } from "../../lib/hl.ts";
import { navigate } from "../../lib/router.ts";
import { GUARDED_POOL, MARKET_DATA_VENUE, blockOf, venueName, venuesOf, type KindLimits } from "../../lib/venues.ts";
import { Button, CopyButton, Empty, Flash, Meter, Panel, Pill, Skeleton, Sparkline, Stat, Table, type Column } from "../../ui/index.ts";
import {
  EXP_KINDS,
  exposureBars,
  floorTone,
  kpis,
  parseLending,
  parsePerps,
  parseSpot,
  pushSample,
  pxDecimals,
  riskView,
  twoSided,
  venueOf,
  type ExpBar,
  type ExpKind,
  type LendingLeg,
  type NavPoint,
  type PerpRow,
  type SpotRow,
} from "./model.ts";
import { BlockedPanel, FillsPanel, useAnalytics } from "../audit/Analytics.tsx";
import "./portfolio.css";

// NAV samples live at module scope so they keep collecting while the screen is hidden (no history endpoint yet).
let samples: readonly NavPoint[] = [];
const sampleListeners = new Set<() => void>();
function addSample(pf: Portfolio) {
  const next = pushSample(samples, pf);
  if (next === samples) return;
  samples = next;
  for (const l of sampleListeners) l();
}
onStream("portfolio", addSample);
const useSamples = () =>
  useSyncExternalStore(
    (l) => {
      sampleListeners.add(l);
      return () => sampleListeners.delete(l);
    },
    () => samples,
  );

function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const STALE_MS = 15_000;
const KIND_LABEL: Record<ExpKind, string> = { spot: "Spot", lending: "Lending", perp: "Perp", lp: "Liquidity" };
// Colour a figure only when it is close to its limit or past it.
const alarm = (t: string): "warn" | "down" | undefined => (t === "warn" || t === "down" ? t : undefined);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "36.0% of $150K cap" over a thin usage bar, for a Stat's second line. */
function capLine(used: number, max: number, maxText: string): ReactNode {
  const pct = max > 0 ? (used / max) * 100 : 0;
  return (
    <>
      <span className={alarm(utilTone(used, max))}>{fmtNum(pct, pct < 10 ? 1 : 0)}%</span> of {maxText} cap
      <Meter compact value={used} max={max} />
    </>
  );
}

export default function PortfolioScreen() {
  const { data: pf, error, updatedAt, refresh } = usePortfolio();
  const { data: state } = useAppState();
  const analytics = useAnalytics();
  useEffect(() => {
    if (pf) addSample(pf);
  }, [pf]);

  if (!pf && error)
    return (
      <div className="screen-pad screen-capped">
        <Panel title="Portfolio" glow="down">
          <Empty title="Portfolio unavailable.">
            <span className="pf-errtext">{error}</span>
            <Button size="sm" onClick={() => void refresh()}>
              Retry
            </Button>
          </Empty>
        </Panel>
      </div>
    );
  if (!pf)
    return (
      <div className="screen-pad screen-capped pf">
        <Panel>
          <Skeleton rows={2} height={22} />
        </Panel>
        <Panel>
          <Skeleton rows={6} />
        </Panel>
      </div>
    );

  const m = state?.mandate ?? null;
  const venues = state?.venues ?? [];
  // A venue is shown while it holds positions or cash, or reports an error; the rest share one muted line.
  const holds = (v: VenueInfo) => {
    const s = venueOf(pf, v.id);
    return !!s && (s.positions.length > 0 || !!s.error || (s.equityUsd ?? 0) > 0);
  };
  const idle = venues.filter((v) => !holds(v));
  const shown = (kind: VenueInfo["kind"]) => venuesOf(venues, kind).filter(holds).map((v) => ({ v, name: venueName(venues, v.id), snap: venueOf(pf, v.id)! }));
  return (
    <div className="screen-pad screen-capped pf">
      <Summary pf={pf} mandate={m} venues={venues} updatedAt={updatedAt} error={error} />
      <div className="pf-cols">
        {shown("spot").map(({ v, name, snap }) => (
          <SpotPanel key={v.id} venue={v} name={name} snap={snap} navUsd={pf.navUsd} state={state} />
        ))}
        {shown("lending").map(({ v, name, snap }) => (
          <LendingPanel key={v.id} title={name} snap={snap} limits={blockOf(m, v.id, "lending")?.limits} />
        ))}
        {shown("perp").map(({ v, name, snap }) => (
          <PerpPanel key={v.id} venue={v} name={name} snap={snap} limits={blockOf(m, v.id, "perp")?.limits} />
        ))}
      </div>
      {idle.length > 0 && (
        <Empty title={`No positions on ${idle.map((v) => venueName(venues, v.id)).join(", ")}.`}>
          <Button size="sm" variant="ghost" onClick={() => navigate("terminal")}>
            Open ticket
          </Button>
        </Empty>
      )}
      <ExposurePanel pf={pf} />
      <div className="pf-cols">
        <BlockedPanel q={analytics} state={state} />
        <FillsPanel q={analytics} state={state} recent={3} />
      </div>
    </div>
  );
}

/** One row of label-over-value pairs: what the account is worth and how close it is to each portfolio limit. */
function Summary({ pf, mandate, venues, updatedAt, error }: { pf: Portfolio; mandate: MandateView | null; venues: readonly VenueInfo[]; updatedAt: number | null; error: string | null }) {
  const pts = useSamples();
  const now = useNow(1000);
  const first = pts[0];
  const change = first && pts.length > 1 ? pf.navUsd - first.v : null;
  const chg = pnl(change);
  const pct = change !== null && first.v > 0 ? (change / first.v) * 100 : null;
  const age = updatedAt ? now - updatedAt : null;
  const k = kpis(pf);
  const r = riskView(pf, mandate, venues);
  const hfTone = r.hfUnknown ? undefined : alarm(floorTone(r.minHf, r.hfFloor));
  const liqTone = r.liqPartial ? undefined : alarm(floorTone(r.nearestLiqPct, r.liqFloorPct));
  return (
    <Panel>
      <div className="pf-stats">
        <Stat
          size="hero"
          label="Net asset value"
          value={fmtUsd(pf.navUsd)}
          flashOn={Math.round(pf.navUsd * 100)}
          sub={age !== null && age > STALE_MS ? <span className="warn">Stale by {fmtAge(age)}</span> : `As of ${fmtTime(pf.asOf, false)} UTC`}
        />
        <Stat
          label={first ? `Change since ${fmtTime(first.t, false)} UTC` : "Change"}
          tone={chg.dir === "flat" ? undefined : chg.dir}
          value={
            change === null ? (
              "—"
            ) : (
              <>
                {chg.text} ({fmtPct(pct, { dp: 2, sign: true })}){pts.length >= 3 && <Sparkline data={pts.map((p) => p.v)} width={64} height={18} baseline={first.v} fill={false} />}
              </>
            )
          }
          sub={change === null ? (k.partial.length ? "Paused while a venue is not reporting" : "Shows after the next update") : `${pts.length} samples`}
          hint="Change in net asset value since this page started collecting samples"
        />
        <Stat
          label="Gross exposure"
          value={fmtUsd(pf.grossExposureUsd, { compact: true })}
          flashOn={Math.round(pf.grossExposureUsd)}
          sub={mandate ? capLine(r.grossUsd, r.grossMax, fmtUsd(r.grossMax, { compact: true })) : undefined}
        />
        <Stat label="Leverage" value={fmtLev(k.grossLeverage, 2)} sub="Gross exposure ÷ NAV" />
        <Stat
          label="Lowest health factor"
          tone={hfTone}
          value={r.hfUnknown ? "—" : fmtHf(r.minHf)}
          sub={r.hfUnknown ? "A lending venue is not reporting" : r.hfFloor !== null ? `Must stay above ${fmtNum(r.hfFloor, 2)}` : undefined}
        />
        <Stat
          label="Nearest liquidation"
          tone={liqTone}
          value={r.nearestLiqPct !== null ? `${fmtPct(r.nearestLiqPct, { dp: 1 })} away` : r.liqPartial ? "—" : "None"}
          sub={r.liqPartial ? "A venue is not reporting" : r.liqFloorPct !== null ? `Must stay above ${fmtPct(r.liqFloorPct, { dp: 0 })}` : undefined}
          hint="Price move to the closest liquidation"
        />
        <Stat
          label="24h drawdown"
          tone={alarm(r.breaker === "tripped" ? "down" : r.breaker)}
          value={fmtPct(r.drawdownPct, { dp: 2 })}
          sub={
            <>
              {r.breaker === "tripped" ? (
                <Pill tone="down" variant="solid">
                  Drawdown breaker tripped
                </Pill>
              ) : (
                <span className={alarm(r.breaker)}>Drawdown breaker: {r.breaker === "ok" ? "OK" : "close"}</span>
              )}
              {mandate && (
                <>
                  {" "}
                  · limit {fmtPct(r.drawdownMax, { dp: 2 })}
                  <Meter compact value={r.drawdownPct} max={r.drawdownMax} />
                </>
              )}
            </>
          }
        />
      </div>
      {k.partial.length > 0 && (
        <p className="pf-note warn">
          {k.venuesUp} of {k.venuesTotal} venues reporting. Net asset value leaves out {k.partial.map((v) => v.label).join(", ")} until it reports again.
        </p>
      )}
      {error && <p className="pf-note dim">Last refresh failed: {error}</p>}
    </Panel>
  );
}

function VenueError({ snap }: { snap: VenueSnapshot }) {
  return (
    <div className="pf-venue-err">
      <span className="t-12 down">{snap.positions.length ? "Stale data, showing the last known positions" : "Not reporting"}</span>
      <span className="pf-errtext">{snap.error}</span>
    </div>
  );
}

function SpotPanel({ venue, name, snap, navUsd, state }: { venue: VenueInfo; name: string; snap: VenueSnapshot; navUsd: number; state: AppState | null }) {
  const rows = parseSpot(snap, navUsd);
  const cols: Column<SpotRow>[] = [
    { key: "sym", header: "Token", pin: "left", className: "pf-strong", render: (r) => r.symbol },
    { key: "qty", header: "Balance", num: true, render: (r) => fmtDecimal(r.qty, 4) },
    { key: "usd", header: "Value", num: true, render: (r) => fmtUsd(r.usd) },
    { key: "nav", header: "Share of NAV", num: true, render: (r) => fmtPct(r.navShare, { dp: 1 }) },
  ];
  const contracts = state?.contracts ?? {};
  return (
    <Panel
      title={`${name} spot`}
      glow={snap.error ? "down" : undefined}
      pad={false}
      actions={
        <span className="t-12">
          <span className="dim">Total</span> <span className="num">{fmtUsd(rows.reduce((t, r) => t + r.usd, 0))}</span>
        </span>
      }
      footer={
        venue.id === GUARDED_POOL && (
          <div className="pf-guard t-12 muted">
            <span title="Pair, size, oracle band and pause are checked on-chain on every swap">Every swap is checked on-chain by GuardHook</span>
            <ContractLink label="Hook" addr={contracts.hook} base={state?.explorerUrl} />
            <ContractLink label="Router" addr={contracts.router} base={state?.explorerUrl} />
          </div>
        )
      }
    >
      {snap.error && <VenueError snap={snap} />}
      <Table columns={cols} rows={rows} rowKey={(r) => r.symbol} empty={<Empty title="No token balances." />} />
    </Panel>
  );
}

function ContractLink({ label, addr, base }: { label: string; addr?: string; base?: string }): ReactNode {
  if (!addr) return null;
  const href = explorerLink(base, addr, "address");
  return (
    <span>
      {label}{" "}
      {href ? (
        <a className="mono" href={href} target="_blank" rel="noreferrer noopener">
          {fmtHash(addr)}
        </a>
      ) : (
        <span className="mono" title={addr}>
          {fmtHash(addr)}
        </span>
      )}
      <CopyButton value={addr} label={`Copy ${label.toLowerCase()} address`} />
    </span>
  );
}

type Leg = LendingLeg & { side: "Supplied" | "Borrowed" };

function LendingPanel({ title, snap, limits }: { title: string; snap: VenueSnapshot; limits?: KindLimits["lending"] }) {
  const env = <span className="t-12 dim">{cap(snap.env)}</span>;
  // An errored snapshot has no health factor, so it must not go through parseLending and read as no debt.
  if (snap.error)
    return (
      <Panel title={title} glow="down" actions={env} pad={false}>
        <VenueError snap={snap} />
      </Panel>
    );
  const v = parseLending(snap);
  const hfTone = alarm(floorTone(v.healthFactor, limits?.min_health_factor ?? null));
  const legs: Leg[] = [...v.supplies.map((l) => ({ ...l, side: "Supplied" as const })), ...v.borrows.map((l) => ({ ...l, side: "Borrowed" as const }))];
  const cols: Column<Leg>[] = [
    { key: "symbol", header: "Asset", pin: "left", className: "pf-strong", render: (r) => r.symbol },
    { key: "side", header: "Side", render: (r) => <span className="muted">{r.side}</span> },
    { key: "amount", header: "Amount", num: true, render: (r) => fmtDecimal(r.amount, 4) },
    { key: "price", header: "Price", num: true, render: (r) => fmtUsd(r.priceUsd) },
    { key: "usd", header: "Value", num: true, pin: "right", render: (r) => (r.side === "Borrowed" ? <span className="down">{fmtUsd(-r.usd)}</span> : fmtUsd(r.usd)) },
    { key: "coll", header: "Collateral", render: (r) => (r.side === "Borrowed" || r.collateral === null ? <span className="dim">—</span> : r.collateral ? "Yes" : <span className="muted">No</span>) },
  ];
  return (
    <Panel title={title} actions={env} glow={hfTone === "down" ? "down" : undefined} pad={false}>
      <div className="pf-stats pf-substats">
        <Stat size="sm" label="Health factor" tone={hfTone} value={fmtHf(v.healthFactor)} sub={limits ? `Must stay above ${fmtNum(limits.min_health_factor, 2)}` : undefined} />
        <Stat size="sm" label="Collateral" value={fmtUsd(v.collateralUsd)} />
        <Stat size="sm" label="Debt" value={fmtUsd(v.debtUsd)} sub={limits ? capLine(v.debtUsd, limits.max_borrow_usd, fmtUsd(limits.max_borrow_usd, { compact: true })) : undefined} />
        <Stat size="sm" label="Net" value={fmtUsd(v.collateralUsd - v.debtUsd)} />
        <Stat
          size="sm"
          label="Liquidation"
          tone={hfTone}
          value={v.liqDropPct === null ? "None" : `${fmtPct(v.liqDropPct, { dp: 1 })} away`}
          sub={v.liqDropPct === null ? "No debt" : "Fall in collateral value"}
        />
      </div>
      <Table columns={cols} rows={legs} rowKey={(r) => `${r.side}:${r.symbol}`} empty={<Empty title="No supplied or borrowed assets." />} />
    </Panel>
  );
}

function PerpPanel({ venue, name, snap, limits }: { venue: VenueInfo; name: string; snap: VenueSnapshot; limits?: KindLimits["perp"] }) {
  const funding = venue.id === MARKET_DATA_VENUE;
  const rows = parsePerps(snap);
  const floor = limits?.min_liquidation_distance_pct ?? null;
  const markets = [...new Set([...(limits?.markets ?? []), ...rows.map((r) => r.market)])];
  const cols: Column<PerpRow>[] = [
    { key: "market", header: "Market", pin: "left", className: "pf-strong", render: (r) => r.market },
    { key: "side", header: "Side", render: (r) => <span className={r.side === "long" ? "up" : "down"}>{cap(r.side)}</span> },
    { key: "lev", header: "Leverage", num: true, render: (r) => fmtLev(r.leverage) },
    { key: "size", header: "Size", num: true, render: (r) => fmtNum(r.size === null ? null : Math.abs(r.size), 4) },
    { key: "ntl", header: "Value", num: true, render: (r) => fmtUsd(r.notionalUsd) },
    { key: "entry", header: "Entry", num: true, render: (r) => fmtUsdPx(r.entryPx, pxDecimals(r.entryPx)) },
    { key: "mark", header: "Mark", num: true, render: (r) => <Flash value={r.markPx}>{fmtUsdPx(r.markPx, pxDecimals(r.entryPx))}</Flash> },
    { key: "liq", header: "Liquidation price", num: true, render: (r) => fmtUsdPx(r.liqPx, pxDecimals(r.entryPx)) },
    { key: "dist", header: "To liquidation", width: 150, render: (r) => <LiqDistance pct={r.liqDistancePct} floor={floor} /> },
    {
      key: "upnl",
      header: "Unrealised PnL",
      num: true,
      pin: "right",
      render: (r) => {
        const p = pnl(r.upnlUsd);
        return <span className={p.dir === "flat" ? "dim" : p.dir}>{p.text}</span>;
      },
    },
    { key: "fund", header: "Funding", num: true, render: (r) => <span className={!r.fundingUsd ? "dim" : r.fundingUsd < 0 ? "down" : "up"}>{fmtUsd(r.fundingUsd, { sign: true })}</span> },
    ...(funding ? [{ key: "rate", header: "Funding rate (1h)", num: true, render: (r: PerpRow) => <FundingNow coin={r.market} side={r.side} /> }] : []),
  ];
  return (
    <Panel
      className="pf-wide"
      title={`${name} perps`}
      glow={snap.error ? "down" : undefined}
      pad={false}
      actions={
        snap.env === "live" ? (
          <Pill tone="down" variant="solid">
            Live money
          </Pill>
        ) : (
          <span className="t-12 dim">{funding ? "Paper, mainnet data" : cap(snap.env)}</span>
        )
      }
    >
      {snap.error && <VenueError snap={snap} />}
      <div className="pf-stats pf-substats">
        <Stat size="sm" label="Account value" value={fmtUsd(snap.equityUsd)} flashOn={snap.equityUsd === undefined ? undefined : Math.round(snap.equityUsd * 100)} />
        {snap.error && snap.leverage === undefined ? (
          <Stat size="sm" label="Leverage" value="—" sub="Venue not reporting" />
        ) : (
          <Stat size="sm" label="Leverage" value={fmtLev(snap.leverage ?? 0, 2)} sub={limits ? capLine(snap.leverage ?? 0, limits.max_leverage, fmtLev(limits.max_leverage, 0)) : undefined} />
        )}
        <Stat
          size="sm"
          label="Nearest liquidation"
          tone={alarm(floorTone(snap.liquidationDistancePct ?? null, floor))}
          value={snap.liquidationDistancePct !== undefined ? `${fmtPct(snap.liquidationDistancePct, { dp: 1 })} away` : snap.error ? "—" : "None"}
          sub={floor !== null ? `Must stay above ${fmtPct(floor, { dp: 0 })}` : undefined}
        />
        {funding && markets.map((c) => <FundingStat key={c} coin={c} />)}
      </div>
      <Table
        columns={cols}
        rows={rows}
        rowKey={(r) => r.market}
        rowTone={(r) => (r.liqDistancePct !== null && floor !== null && r.liqDistancePct < floor ? "down" : undefined)}
        empty={<Empty title="No open positions." />}
      />
    </Panel>
  );
}

function LiqDistance({ pct, floor }: { pct: number | null; floor: number | null }) {
  if (pct === null) return <span className="dim">—</span>;
  const span = (floor ?? 10) * 3;
  const tone = alarm(floorTone(pct, floor));
  return (
    <span className="pf-liq">
      <span className="pf-liq-track">
        <span className={`pf-liq-fill ${tone ? `bg-${tone}` : ""}`} style={{ transform: `scaleX(${Math.min(pct / span, 1)})` }} />
        {floor !== null && <span className="pf-liq-floor" style={{ left: `${(floor / span) * 100}%` }} title={`Must stay above ${floor}%`} />}
      </span>
      <span className={`num ${tone ?? ""}`}>{fmtPct(pct, { dp: 1 })}</span>
    </span>
  );
}

function FundingStat({ coin }: { coin: string }) {
  const ctx = useAssetCtx(coin);
  const hourly = ctx ? Number(ctx.funding) : NaN;
  const ok = Number.isFinite(hourly);
  return (
    <Stat
      size="sm"
      label={`${coin} funding (1h / yearly)`}
      value={ok ? `${fmtPct(hourly * 100, { dp: 4, sign: true })} / ${fmtPct(fundingAprPct(hourly), { dp: 1, sign: true })}` : "Connecting…"}
      hint="Hourly funding rate; the yearly figure is simple (× 8760). Positive: longs pay shorts."
    />
  );
}

function FundingNow({ coin, side }: { coin: string; side: PerpRow["side"] }) {
  const ctx = useAssetCtx(coin);
  const hourly = ctx ? Number(ctx.funding) : NaN;
  if (!Number.isFinite(hourly)) return <span className="dim">—</span>;
  const pays = (side === "long") === hourly > 0;
  return (
    <span className={hourly === 0 ? "dim" : pays ? "down" : "up"} title={`${fmtPct(fundingAprPct(hourly), { dp: 2, sign: true })} a year (simple)`}>
      {hourly === 0 ? "Flat" : pays ? "Pays" : "Earns"} {fmtPct(Math.abs(hourly) * 100, { dp: 4 })}
    </span>
  );
}

function ExposurePanel({ pf }: { pf: Portfolio }) {
  const bars = exposureBars(pf.exposure);
  const k = kpis(pf);
  const both = twoSided(bars);
  const segs = (b: ExpBar) => [...b.long, ...b.short];
  // Only the kinds that hold something get a column; the coloured square in the header is the bar's legend.
  const kinds = EXP_KINDS.filter((kind) => bars.some((b) => segs(b).some((s) => s.kind === kind)));
  const cols: Column<ExpBar>[] = [
    {
      key: "asset",
      header: "Asset",
      pin: "left",
      render: (b) => (
        <>
          <span className="pf-strong">{b.asset}</span>
          {b.stable && <span className="dim"> cash</span>}
        </>
      ),
    },
    ...kinds.map(
      (kind): Column<ExpBar> => ({
        key: kind,
        header: (
          <>
            <i className={`pf-seg pf-key k-${kind}`} />
            {KIND_LABEL[kind]}
          </>
        ),
        num: true,
        render: (b) => {
          const usd = segs(b).find((s) => s.kind === kind)?.usd;
          return usd ? <span className={usd < 0 ? "down" : undefined}>{fmtUsd(usd)}</span> : <span className="dim">—</span>;
        },
      }),
    ),
    { key: "net", header: "Net", num: true, pin: "right", className: "pf-strong", render: (b) => fmtUsd(b.netUsd, { sign: true }) },
    {
      key: "bar",
      // With no asset net short the bars start at the left edge: long legs, and the mark shows the net.
      header: both ? (
        <span className="pf-exp-axis">
          <span>Short</span>
          <span>Long</span>
        </span>
      ) : (
        <span title="Each bar is the asset's long legs; the mark on it is the net after any short leg">Long</span>
      ),
      className: "pf-exp-cell",
      render: (b) => (
        <div className="pf-exp-bar" data-stable={b.stable || undefined} data-one={!both || undefined}>
          {both && (
            <div className="pf-exp-half neg">
              {b.short.map((s) => (
                <i key={s.kind} className={`pf-seg k-${s.kind}`} style={{ width: `${s.width}%` }} title={`${KIND_LABEL[s.kind]} ${fmtUsd(s.usd)}`} />
              ))}
            </div>
          )}
          <div className="pf-exp-half pos">
            {b.long.map((s) => (
              <i key={s.kind} className={`pf-seg k-${s.kind}`} style={{ width: `${s.width}%` }} title={`${KIND_LABEL[s.kind]} ${fmtUsd(s.usd)}`} />
            ))}
          </div>
          <span className="pf-exp-net" style={{ left: `${both ? 50 + b.netAt / 2 : b.netAt}%` }} title={`Net ${fmtUsd(b.netUsd, { sign: true })}`} />
        </div>
      ),
    },
  ];
  return (
    <Panel
      title="Exposure by asset"
      pad={false}
      actions={
        <span className="t-12">
          <span className="dim">Net directional</span> <span className="num">{fmtUsd(k.netDirectionalUsd, { sign: true, compact: true })}</span>
          {k.netPctNav !== null && <span className="dim num"> · {fmtPct(k.netPctNav, { dp: 1, sign: true })} of NAV</span>}
        </span>
      }
    >
      <Table columns={cols} rows={bars} rowKey={(b) => b.asset} empty={<Empty title="No exposure yet." />} />
    </Panel>
  );
}
