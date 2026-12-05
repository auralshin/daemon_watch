// Terminal: Hyperliquid chart, book and trades, the gated order ticket for every installed venue, and account tabs.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { api } from "../../api/client.ts";
import { useApi, useAppState, usePortfolio } from "../../api/hooks.ts";
import { useFeed } from "../../api/stream.ts";
import { registerCommands } from "../../lib/commands.ts";
import { fetchPerpMeta } from "../../lib/hl.ts";
import type { CandleInterval } from "../../lib/hl-core.ts";
import { navigate, useRoute } from "../../lib/router.ts";
import { blockOf } from "../../lib/venues.ts";
import { BookPanel } from "./BookPanel.tsx";
import { BottomTabs } from "./BottomTabs.tsx";
import { ChartPanel, type OrderLine } from "./ChartPanel.tsx";
import { openOrders, parseVenueOrders } from "./feed.ts";
import { Ticket } from "./Ticket.tsx";
import { EMPTY_DRAFT, actionKey, parseCommand, resolveVenues, toAction, type Draft } from "./ticket.ts";
import { usePreview } from "./usePreview.ts";
import "./terminal.css";

// Palette prefills live at module level so "buy 0.5 ETH" works from any screen; the terminal applies them when shown.
let pending: Partial<Draft> | null = null;
const pendingListeners = new Set<() => void>();
function prefill(patch: Partial<Draft>) {
  pending = patch;
  for (const l of pendingListeners) l();
  navigate("terminal", patch.market ? { market: patch.market } : undefined);
}
registerCommands([
  {
    id: "ticket:text",
    title: "Ticket: type “buy 0.5 ETH”, “swap 1500 USDC to WETH” or “supply 1 WETH”",
    group: "Trade",
    keywords: "buy sell long short swap supply borrow repay withdraw order ticket",
    match: (q) => parseCommand(q)?.title ?? null,
    run: (q) => {
      const c = parseCommand(q);
      if (c) prefill(c.patch);
    },
  },
]);

const MARKET_RE = /^[A-Z0-9]{2,10}$/;
type Layout = "wide" | "mid" | "narrow";

function useLayout(ref: RefObject<HTMLElement | null>): Layout {
  const [mode, setMode] = useState<Layout>("wide");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      const w = e.contentRect.width;
      setMode(w >= 1240 ? "wide" : w >= 880 ? "mid" : "narrow");
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return mode;
}

export default function TerminalScreen() {
  const route = useRoute();
  const { data: state } = useAppState();
  const { data: portfolio, error: portfolioError } = usePortfolio();
  const feed = useFeed();
  const meta = useApi(() => fetchPerpMeta(), []);
  const rootRef = useRef<HTMLDivElement>(null);
  const layout = useLayout(rootRef);

  const param = route.screen === "terminal" ? route.params.get("market")?.toUpperCase() : undefined;
  const [market, setMarket] = useState(() => (param && MARKET_RE.test(param) ? param : "ETH"));
  useEffect(() => {
    if (param && MARKET_RE.test(param)) setMarket(param);
  }, [param]);
  const [interval, setCandleInterval] = useState<CandleInterval>("15m");

  const [raw, setDraft] = useState<Draft>(() => ({ ...EMPTY_DRAFT, market }));
  useEffect(() => setDraft((d) => (d.market === market ? d : { ...d, market })), [market]);
  const venues = state?.venues;
  const draft = useMemo(() => resolveVenues(raw, venues ?? []), [raw, venues]);
  const perp = blockOf(state?.mandate, draft.perpVenue, "perp");
  const mandateMarkets = perp?.limits.markets ?? ["ETH", "BTC"];

  const next = useSyncExternalStore(
    (l) => {
      pendingListeners.add(l);
      return () => pendingListeners.delete(l);
    },
    () => pending,
  );
  useEffect(() => {
    if (!next) return;
    pending = null;
    setDraft((d) => ({ ...d, ...next }));
  }, [next]);
  const applyPatch = (p: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...p }));
    if (p.market && p.market !== market) navigate("terminal", { market: p.market });
  };

  const action = useMemo(() => toAction(draft), [draft]);
  const preview = usePreview(action);
  // Polled because the venue fills a resting order later without a feed row; a new feed row asks again at once.
  const venueOrders = useApi((signal) => api.orders(signal), [feed[feed.length - 1]?.id], { intervalMs: 5000 });
  const orders = useMemo(() => openOrders(parseVenueOrders(venueOrders.data), feed), [venueOrders.data, feed]);
  const metaList = meta.data ?? [];
  const marketMeta = metaList.find((x) => x.name === market);
  const markets = useMemo(() => {
    const inM = new Set(mandateMarkets);
    const all = metaList.length ? metaList.map((x) => x.name) : mandateMarkets;
    const list = [...new Set([...mandateMarkets, ...all, market])];
    return list.map((name) => ({ name, inMandate: inM.has(name) }));
  }, [mandateMarkets.join(), metaList, market]);

  const pos = portfolio?.venues.find((v) => v.venue === draft.perpVenue)?.positions.find((p) => p.asset === market);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

  const order = useMemo<OrderLine | null>(() => {
    if (draft.tab !== "perp" || draft.perpMode !== "order" || draft.orderType === "ioc" || draft.market !== market) return null;
    const px = Number(draft.price);
    if (!Number.isFinite(px) || px <= 0) return null;
    const r = preview.resultKey === actionKey(action) ? preview.result : null;
    const tone = r?.status === "rejected" ? "down" : r?.status === "previewed" ? "guard" : "accent";
    return { px, tone, title: `${draft.side === "buy" ? "Buy" : "Sell"} ${draft.size || ""}`.trim() };
  }, [draft, market, preview.result, preview.resultKey, action]);

  const goMarket = (m: string) => navigate("terminal", { market: m });
  const setPrice = (px: string) => setDraft((d) => ({ ...d, tab: "perp", perpMode: "order", price: px, orderType: d.orderType === "ioc" ? "limit" : d.orderType }));

  return (
    <div className="tm" ref={rootRef} data-layout={layout}>
      <div className="tm-grid">
        <div className="tm-a-chart">
          <ChartPanel
            market={market}
            markets={markets}
            onMarket={goMarket}
            interval={interval}
            onInterval={setCandleInterval}
            feed={feed}
            bandBps={perp?.limits.markets.includes(market) ? perp.limits.price_band_bps : null}
            entry={num(pos?.detail.entryPx)}
            liq={num(pos?.detail.liquidationPx)}
            order={order}
            szDecimals={marketMeta?.szDecimals}
          />
        </div>
        {layout !== "mid" && (
          <div className="tm-a-book">
            <BookPanel market={market} onPrice={setPrice} szDecimals={marketMeta?.szDecimals ?? 4} />
          </div>
        )}
        <div className="tm-a-ticket">
          <Ticket draft={draft} setDraft={setDraft} action={action} preview={preview} state={state} portfolio={portfolio} meta={marketMeta} orders={orders} />
        </div>
        <div className="tm-a-tabs">
          <BottomTabs
            withBook={layout === "mid"}
            market={market}
            feed={feed}
            orders={orders}
            portfolio={portfolio}
            portfolioError={portfolioError}
            explorerUrl={state?.explorerUrl}
            meta={metaList}
            venues={venues ?? []}
            onPrefill={applyPatch}
            onPrice={setPrice}
          />
        </div>
      </div>
    </div>
  );
}
