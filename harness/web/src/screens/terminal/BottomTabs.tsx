import { useMemo, useState } from "react";
import { useApprovals } from "../../api/hooks.ts";
import type { FeedEntry, Portfolio, Position, VenueInfo } from "../../api/types.ts";
import { fmtDecimal, fmtHash, fmtLev, fmtNum, fmtPct, fmtPx, fmtTime, fmtUsd, fmtUsdPx, pnl, tidyAmounts } from "../../lib/format.ts";
import { roundSize } from "../../lib/hl-core.ts";
import type { PerpMeta } from "../../lib/hl.ts";
import { venueName } from "../../lib/venues.ts";
import { Button, Empty, GateDots, Panel, Pill, Table, Tabs, UntrustedText, type Column } from "../../ui/index.ts";
import { BookView, GroupSelect, TradesView } from "./BookPanel.tsx";
import { agentIntents, fillRows, stopChecks, stopReason, stopResult, type FillRow, type OrderRow } from "./feed.ts";
import { pxDp, type Draft } from "./ticket.ts";
import { TxLink } from "./TxLink.tsx";

type TabId = "positions" | "orders" | "fills" | "intents" | "book" | "trades";
type Row = Position & { key: string };

const n = (v: unknown): number | null => {
  const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(x) ? x : null;
};
const s = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

export function BottomTabs(props: {
  withBook: boolean;
  market: string;
  feed: readonly FeedEntry[];
  orders: readonly OrderRow[];
  portfolio: Portfolio | null;
  portfolioError: string | null;
  explorerUrl?: string;
  meta: readonly PerpMeta[];
  venues: readonly VenueInfo[];
  onPrefill: (p: Partial<Draft>) => void;
  onPrice: (px: string) => void;
}) {
  const { withBook, market, feed, orders, portfolio, portfolioError, explorerUrl, meta, venues, onPrefill, onPrice } = props;
  const [tab, setTab] = useState<TabId>("positions");
  const [group, setGroup] = useState(0);
  const rows = useMemo<Row[]>(() => (portfolio?.venues ?? []).flatMap((v) => v.positions.map((p, i) => ({ ...p, key: `${v.venue}:${p.label}:${i}` }))), [portfolio]);
  const fills = useMemo(() => fillRows(feed), [feed]);
  const intents = useMemo(() => agentIntents(feed), [feed]);
  const venueErrors = (portfolio?.venues ?? []).filter((v) => v.error);
  const szDec = (m: string) => meta.find((x) => x.name === m)?.szDecimals ?? 4;
  const usdPx = (v: number | null, perp?: string) => fmtUsdPx(v, pxDp(v, perp ? meta.find((x) => x.name === perp)?.szDecimals : undefined));
  const approvals = useApprovals();
  const result = (e: FeedEntry) => stopResult(e, approvals.data, Date.now());
  const current = !withBook && (tab === "book" || tab === "trades") ? "positions" : tab;

  const tabs = [
    { id: "positions" as const, label: "Positions", count: rows.length },
    { id: "orders" as const, label: "Open orders", count: orders.length },
    { id: "fills" as const, label: "Fills", count: fills.length },
    { id: "intents" as const, label: "Stopped agent orders", count: intents.length },
    ...(withBook ? [{ id: "book" as const, label: "Order book" }, { id: "trades" as const, label: "Trades" }] : []),
  ];

  const close = (p: Row) => {
    const size = n(p.detail.size);
    if (p.kind === "perp" && size) onPrefill({ tab: "perp", perpVenue: p.venue, perpMode: "order", market: p.asset, side: size > 0 ? "sell" : "buy", orderType: "ioc", size: roundSize(Math.abs(size), szDec(p.asset)), reduceOnly: true, rationale: "close position" });
    else if (p.kind === "lending") onPrefill({ tab: "lend", lendVenue: p.venue, lendType: p.usd < 0 ? "repay" : "withdraw", asset: p.label.split(" ")[0], amount: "max" });
    else if (p.kind === "spot") onPrefill({ tab: "spot", spotType: "swap", spotVenue: p.venue, tokenIn: p.asset, tokenOut: p.asset === "USDC" ? "WETH" : "USDC", amountIn: s(p.detail.qty) ?? "" });
  };

  const perpOf = (p: Row) => (p.kind === "perp" ? p.asset : undefined);
  const posCols: Column<Row>[] = [
    { key: "venue", header: "Venue", render: (p) => <span className="muted">{venueName(venues, p.venue)}</span> },
    { key: "label", header: "Position", render: (p) => <span className="tm-strong">{p.label}</span> },
    {
      key: "size",
      header: "Size",
      num: true,
      render: (p) => {
        const size = n(p.detail.size);
        if (size !== null) return <span className={size >= 0 ? "up" : "down"}>{fmtNum(size, szDec(p.asset))}</span>;
        return fmtDecimal(s(p.detail.amount) ?? s(p.detail.qty), 6);
      },
    },
    { key: "usd", header: "Value", num: true, render: (p) => <span className={p.usd < 0 ? "down" : undefined}>{fmtUsd(p.usd)}</span> },
    { key: "entry", header: "Entry", num: true, render: (p) => usdPx(n(p.detail.entryPx), perpOf(p)) },
    { key: "mark", header: "Mark", num: true, render: (p) => usdPx(n(p.detail.markPx) ?? n(p.detail.priceUsd), perpOf(p)) },
    {
      key: "pnl",
      header: "Unrealised PnL",
      num: true,
      render: (p) => {
        const v = pnl(n(p.detail.unrealizedPnlUsd));
        return <span className={v.dir === "flat" ? "dim" : v.dir}>{v.text}</span>;
      },
    },
    {
      key: "liq",
      header: "Liquidation price",
      num: true,
      render: (p) => {
        const liq = n(p.detail.liquidationPx);
        const mark = n(p.detail.markPx);
        if (liq === null || mark === null || liq <= 0) return <span className="dim">—</span>;
        const dist = (Math.abs(mark - liq) / mark) * 100;
        return (
          <span className="tm-liq">
            {usdPx(liq, perpOf(p))}
            <span className={dist < 10 ? "down" : dist < 25 ? "warn" : "dim"} title={`${fmtPct(dist, { dp: 1 })} from mark`}>
              {fmtPct(dist, { dp: 1 })}
            </span>
          </span>
        );
      },
    },
    { key: "lev", header: "Leverage", num: true, render: (p) => (p.detail.collateral === true ? <span className="muted">Collateral</span> : fmtLev(n(p.detail.leverage))) },
    {
      key: "act",
      header: "",
      align: "right",
      pin: "right",
      render: (p) => (
        <Button size="sm" variant="ghost" onClick={() => close(p)} title="Fills the ticket for you. The order still goes through every check.">
          {p.kind === "perp" ? "Close" : p.kind === "lending" ? (p.usd < 0 ? "Repay" : "Withdraw") : "Swap"}
        </Button>
      ),
    },
  ];

  const orderCols: Column<OrderRow>[] = [
    { key: "time", header: "Placed", num: true, render: (o) => fmtTime(o.time, false) },
    { key: "market", header: "Market", render: (o) => <span className="tm-strong">{o.market}-PERP</span> },
    { key: "side", header: "Side", render: (o) => <span className={o.side === "buy" ? "up" : "down"}>{o.side === "buy" ? "Buy" : "Sell"}</span> },
    { key: "px", header: "Price", num: true, render: (o) => usdPx(n(o.px), o.market) },
    { key: "size", header: "Size left", num: true, render: (o) => fmtNum(o.size, szDec(o.market)) },
    { key: "cloid", header: "Order id", render: (o) => <span className="mono dim">{fmtHash(o.cloid, 8, 4)}</span> },
    {
      key: "act",
      header: "",
      align: "right",
      pin: "right",
      render: (o) => (
        <Button size="sm" variant="ghost" onClick={() => onPrefill({ tab: "perp", perpVenue: o.venue, perpMode: "cancel", market: o.market, cloid: o.cloid })} title="Fills the ticket for you. The cancel still goes through every check.">
          Cancel
        </Button>
      ),
    },
  ];

  const fillCols: Column<FillRow>[] = [
    { key: "time", header: "Time", num: true, render: (f) => fmtTime(f.time, false) },
    { key: "venue", header: "Venue", render: (f) => <span className="muted">{f.venue ? venueName(venues, f.venue) : "—"}</span> },
    { key: "summary", header: "Action", render: (f) => <UntrustedText text={f.summary} variant="inline" /> },
    {
      key: "size",
      header: "Filled",
      num: true,
      render: (f) => {
        const text = f.size === null ? "—" : `${fmtNum(f.size, 4)}${f.unit ? ` ${f.unit}` : ""}`;
        return f.side ? <span className={f.side === "buy" ? "up" : "down"}>{text}</span> : text;
      },
    },
    { key: "px", header: "Average price", num: true, render: (f) => (f.px === null ? <span className="dim">—</span> : f.pxUnit ? `${fmtPx(f.px)} ${f.pxUnit}` : usdPx(f.px, f.market)) },
    { key: "fee", header: "Fee", num: true, render: (f) => fmtUsd(f.feeUsd) },
    { key: "tx", header: "Transaction", render: (f) => <TxLink base={explorerUrl} hash={f.txHash} /> },
  ];

  const intentCols: Column<FeedEntry>[] = [
    { key: "time", header: "Time", num: true, render: (e) => fmtTime(e.time, false) },
    { key: "actor", header: "From", render: (e) => <UntrustedText text={e.actor} variant="inline" /> },
    { key: "summary", header: "Order", render: (e) => <UntrustedText text={e.summary} variant="inline" /> },
    { key: "gates", header: "Checks", render: (e) => <GateDots {...stopChecks(e, result(e).tone === "warn")} /> },
    {
      key: "status",
      header: "Result",
      render: (e) => {
        const r = result(e);
        return r.tone ? <Pill tone={r.tone}>{r.text}</Pill> : r.text;
      },
    },
    {
      key: "reason",
      header: "Reason",
      className: "tm-reason",
      render: (e) => {
        const why = stopReason(e);
        return why ? <UntrustedText text={tidyAmounts(why)} variant="inline" maxChars={160} /> : <span className="dim">—</span>;
      },
    },
  ];

  // The only way to the ticket's order-id box when the order is not in the list (a live venue reports no client id).
  const cancelById = (
    <Button size="sm" variant="ghost" onClick={() => onPrefill({ tab: "perp", perpMode: "cancel", cloid: "" })}>
      Cancel by order id
    </Button>
  );

  return (
    <Panel pad={false} className="tm-tabs" title={<Tabs className="fade-x" tabs={tabs} value={current} onChange={setTab} aria-label="Account" />} actions={current === "book" ? <GroupSelect market={market} value={group} onChange={setGroup} /> : current === "orders" ? cancelById : undefined}>
      {current === "positions" &&
        (portfolioError && !portfolio ? (
          <Empty title="Could not load positions.">{portfolioError}</Empty>
        ) : (
          <>
            {venueErrors.length > 0 && (
              <div className="tm-venuewarn t-12 warn">
                {venueErrors.map((v) => v.label).join(", ")}: no data from the venue right now, so figures may be incomplete.
              </div>
            )}
            <Table
              columns={posCols}
              rows={rows}
              rowKey={(p) => p.key}
              loading={!portfolio}
              rowTone={(p) => (p.asset === market && p.kind === "perp" ? "accent" : undefined)}
              empty={<Empty title="No open positions." />}
            />
          </>
        ))}
      {current === "orders" && <Table columns={orderCols} rows={orders} rowKey={(o) => o.cloid} empty={<Empty title="No open orders." />} />}
      {current === "fills" && <Table columns={fillCols} rows={fills} rowKey={(f) => f.id} empty={<Empty title="No fills yet." />} />}
      {current === "intents" && (
        <Table
          columns={intentCols}
          rows={intents}
          rowKey={(e) => e.id}
          rowTone={(e) => result(e).tone ?? undefined}
          empty={<Empty title="Nothing stopped.">Agent orders the mandate blocks or holds for approval show here. Blocked ones are also a red ✕ on the chart.</Empty>}
        />
      )}
      {current === "book" && <BookView market={market} group={group} onPrice={onPrice} szDecimals={szDec(market)} />}
      {current === "trades" && <TradesView market={market} />}
    </Panel>
  );
}

