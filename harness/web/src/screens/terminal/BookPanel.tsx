import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { fmtAge, fmtDecimal, fmtNum, fmtPx, fmtTime } from "../../lib/format.ts";
import { cumulative, spread, type Level } from "../../lib/hl-core.ts";
import { useHlStatus, useL2Book, useTrades } from "../../lib/hl.ts";
import { Empty, Flash, Panel, Select, Skeleton, Tabs } from "../../ui/index.ts";
import { useNow } from "./useNow.ts";

type Group = { nSigFigs?: 2 | 3 | 4 | 5; mantissa?: 1 | 2 | 5 };
const GROUPS: readonly Group[] = [{}, { nSigFigs: 5, mantissa: 2 }, { nSigFigs: 5, mantissa: 5 }, { nSigFigs: 4 }, { nSigFigs: 3 }];
const ROWS = 11;
const STALE_MS = 3000;

/** Tick size a grouping gives at this price: 10^(integer digits − sig figs) × mantissa. */
function tickLabel(g: Group, mid: number | null): string {
  if (!mid) return g.nSigFigs ? `${g.nSigFigs} sf${g.mantissa ? ` ×${g.mantissa}` : ""}` : "native";
  const intDigits = Math.max(1, Math.floor(Math.log10(mid)) + 1);
  const tick = 10 ** (intDigits - (g.nSigFigs ?? 5)) * (g.mantissa ?? 1);
  return tick >= 1 ? fmtNum(tick, 0) : String(Number(tick.toPrecision(3)));
}

export function BookPanel({ market, onPrice, szDecimals }: { market: string; onPrice: (px: string) => void; szDecimals: number }) {
  const [tab, setTab] = useState<"book" | "trades">("book");
  const [group, setGroup] = useState(0);
  return (
    <Panel
      pad={false}
      className="tm-book"
      title={<Tabs tabs={[{ id: "book", label: "Order book" }, { id: "trades", label: "Trades" }]} value={tab} onChange={setTab} size="sm" aria-label="Book or trades" />}
      actions={tab === "book" && <GroupSelect market={market} value={group} onChange={setGroup} />}
    >
      {tab === "book" ? <BookView market={market} group={group} onPrice={onPrice} szDecimals={szDecimals} /> : <TradesView market={market} />}
    </Panel>
  );
}

export function GroupSelect({ market, value, onChange }: { market: string; value: number; onChange: (i: number) => void }) {
  const book = useL2Book(market, GROUPS[value]);
  const mid = book ? (spread(book)?.mid ?? null) : null;
  return (
    <Select aria-label="Price grouping" value={value} onChange={(e) => onChange(Number(e.target.value))} className="tm-group">
      {GROUPS.map((g, i) => (
        <option key={i} value={i}>
          {tickLabel(g, mid)}
        </option>
      ))}
    </Select>
  );
}

export function BookView({ market, group, onPrice, szDecimals }: { market: string; group: number; onPrice: (px: string) => void; szDecimals: number }) {
  const book = useL2Book(market, GROUPS[group]);
  const hl = useHlStatus();
  const now = useNow(1000);
  // Levels per side that fit as whole rows; totals and the share bar are worked out from what is shown.
  const asksRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(ROWS);
  const loaded = !!book;
  useLayoutEffect(() => {
    const el = asksRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFit(Math.max(1, Math.floor(el.clientHeight / ((el.firstElementChild as HTMLElement | null)?.offsetHeight || 20)))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [loaded]);
  const view = useMemo(() => {
    if (!book) return null;
    const asks = book.asks.slice(0, fit);
    const bids = book.bids.slice(0, fit);
    const askCum = cumulative(asks);
    const bidCum = cumulative(bids);
    const max = Math.max(askCum[askCum.length - 1] ?? 0, bidCum[bidCum.length - 1] ?? 0) || 1;
    const bidTot = bidCum[bidCum.length - 1] ?? 0;
    const askTot = askCum[askCum.length - 1] ?? 0;
    const dp = Math.max(...[asks[0], bids[0]].map((l) => l?.px.split(".")[1]?.length ?? 0));
    return { asks, bids, askCum, bidCum, max, dp, sp: spread(book), bidShare: bidTot + askTot > 0 ? bidTot / (bidTot + askTot) : 0.5 };
  }, [book, fit]);
  const age = book ? now - book.receivedAt : null;
  const down = hl.state !== "open";
  if (!view) return hl.error && hl.state !== "open" ? <Empty title="No order book right now.">{hl.error}</Empty> : <Skeleton rows={14} height={14} />;
  const row = (l: Level, cum: number, side: "bid" | "ask", i: number) => (
    <button key={i} type="button" className={`tm-lvl tm-${side}`} onClick={() => onPrice(l.px)} title="Use this price in the ticket">
      <i className="tm-depth" style={{ transform: `scaleX(${cum / view.max})` }} />
      <span className="num tm-px">{fmtDecimal(l.px)}</span>
      <span className="num">{fmtDecimal(l.sz)}</span>
      <span className="num dim">{fmtNum(cum, szDecimals > 2 ? 2 : szDecimals)}</span>
    </button>
  );
  return (
    <div className={`tm-bookbody${down || (age !== null && age > STALE_MS) ? " tm-dim" : ""}`}>
      <div className="tm-lvl tm-lvl-head label">
        <span>Price</span>
        <span>Size ({market})</span>
        <span>Total</span>
      </div>
      <div className="tm-asks" ref={asksRef}>{view.asks.map((l, i) => row(l, view.askCum[i], "ask", i)).reverse()}</div>
      <div className="tm-spread num">
        <span className="tm-mid">{fmtPx(view.sp?.mid)}</span>
        <span className="dim">Spread {fmtNum(view.sp?.abs, view.dp)} ({fmtNum(view.sp?.bps, 2)} bps)</span>
        {age !== null && age > STALE_MS && <span className="stale">stale {fmtAge(age)}</span>}
      </div>
      <div className="tm-bids">{view.bids.map((l, i) => row(l, view.bidCum[i], "bid", i))}</div>
      <div className="tm-imb" title="Share of visible depth on each side">
        <span className="num up">Bids {fmtNum(view.bidShare * 100, 0)}%</span>
        <div className="tm-imb-bar">
          <i style={{ transform: `scaleX(${view.bidShare})` }} />
        </div>
        <span className="num down">{fmtNum((1 - view.bidShare) * 100, 0)}% Asks</span>
      </div>
      {down && <div className="tm-reconnect">Reconnecting…</div>}
    </div>
  );
}

export function TradesView({ market }: { market: string }) {
  const trades = useTrades(market);
  if (!trades.length) return <Skeleton rows={14} height={14} />;
  return (
    <div className="tm-trades">
      <div className="tm-trade tm-lvl-head label">
        <span>Price</span>
        <span>Size</span>
        <span>Time</span>
      </div>
      {trades.map((t, i) => (
        // Side "B" is read as the buyer being the aggressor (unverified in the docs).
        <div key={`${t.time}:${t.tid}`} className={`tm-trade ${t.side === "B" ? "up" : "down"}`}>
          {i === 0 ? (
            <Flash value={t.tid} dir={t.side === "B" ? "up" : "down"} className="num">
              {fmtDecimal(t.px)}
            </Flash>
          ) : (
            <span className="num">{fmtDecimal(t.px)}</span>
          )}
          <span className="num tm-ink">{fmtDecimal(t.sz)}</span>
          <span className="num dim">{fmtTime(t.time, false)}</span>
        </div>
      ))}
    </div>
  );
}
