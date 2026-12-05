// Order ticket: raw form state (strings, as typed) is parsed once into the typed Action the gates receive.
// Amounts stay decimal strings end to end; the server's gate 1 is the format authority, so typos reach it and show there.
import type { Action, PipelineResult, VenueId, VenueInfo, VenueKind } from "../../api/types.ts";
import { fmtDecimal } from "../../lib/format.ts";
import { roundPerpPx } from "../../lib/hl-core.ts";

export type TicketTab = "spot" | "lend" | "perp";
export type SpotType = "swap" | "lp-add" | "lp-remove";
export type LendType = "supply" | "withdraw" | "borrow" | "repay" | "collateral";
export type PerpMode = "order" | "leverage" | "cancel";
export type PerpOrderType = "ioc" | "limit" | "alo";

/** Every tab keeps its own fields and venue, so switching tabs never loses input. */
export type Draft = {
  tab: TicketTab;
  spotVenue: VenueId;
  lendVenue: VenueId;
  perpVenue: VenueId;
  spotType: SpotType;
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  /** LP pair as "A/B", one of the mandate's pairs. */
  lpPair: string;
  lowerPx: string;
  upperPx: string;
  amountUsd: string;
  lendType: LendType;
  asset: string;
  amount: string;
  enabled: boolean;
  perpMode: PerpMode;
  market: string;
  side: "buy" | "sell";
  orderType: PerpOrderType;
  size: string;
  price: string;
  reduceOnly: boolean;
  leverage: number;
  cloid: string;
  rationale: string;
};

export const SPOT_TOKENS = ["USDC", "WETH", "WBTC"] as const;
export const LEND_ASSETS = ["WETH", "USDC", "WBTC"] as const;

export const EMPTY_DRAFT: Draft = {
  tab: "perp",
  spotVenue: "",
  lendVenue: "",
  perpVenue: "",
  spotType: "swap",
  tokenIn: "USDC",
  tokenOut: "WETH",
  amountIn: "",
  lpPair: "",
  lowerPx: "",
  upperPx: "",
  amountUsd: "",
  lendType: "supply",
  asset: "WETH",
  amount: "",
  enabled: true,
  perpMode: "order",
  market: "ETH",
  side: "buy",
  orderType: "ioc",
  size: "",
  price: "",
  reduceOnly: false,
  leverage: 1,
  cloid: "",
  rationale: "",
};

export const TAB_KIND = { perp: "perp", spot: "spot", lend: "lending" } as const satisfies Record<TicketTab, VenueKind>;
export const TABS_ORDER: readonly TicketTab[] = ["perp", "spot", "lend"];
const VENUE_FIELD = { spot: "spotVenue", lend: "lendVenue", perp: "perpVenue" } as const satisfies Record<TicketTab, keyof Draft>;
const SPOT_ORDER: readonly SpotType[] = ["swap", "lp-add", "lp-remove"];
const LEND_ORDER: readonly LendType[] = ["supply", "withdraw", "borrow", "repay", "collateral"];
const PERP_ORDER: readonly PerpMode[] = ["order", "leverage", "cancel"];

export const venueOfDraft = (d: Draft): VenueId => d[VENUE_FIELD[d.tab]];

export const TAB_NAME: Record<TicketTab, string> = { perp: "Perp", spot: "Spot", lend: "Lend" };
/** "Perp · Hyperliquid"; several venues show their shared leading words ("Lend · Aave") or a count. */
export function tabTitle(tab: TicketTab, names: readonly string[]): string {
  if (!names.length) return TAB_NAME[tab];
  const words = names.map((n) => n.split(" "));
  let i = 0;
  while (i < words[0].length && words.every((w) => w[i] === words[0][i])) i++;
  return `${TAB_NAME[tab]} · ${i ? words[0].slice(0, i).join(" ") : `${names.length} venues`}`;
}

/** Points each tab at an installed venue of its kind, the ticket at a tab that has one, and each action at one its venue takes. */
export function resolveVenues(d: Draft, venues: readonly VenueInfo[]): Draft {
  const pick = (tab: TicketTab) => {
    const ofKind = venues.filter((v) => v.kind === TAB_KIND[tab]);
    return ofKind.find((v) => v.id === d[VENUE_FIELD[tab]]) ?? ofKind[0];
  };
  const has = { spot: pick("spot"), lend: pick("lend"), perp: pick("perp") };
  const takes = <T extends string>(v: VenueInfo | undefined, cur: T, order: readonly T[]): T => {
    const ok = (t: T) => !v || (v.types as readonly string[]).includes(t);
    return ok(cur) ? cur : (order.find(ok) ?? cur);
  };
  return {
    ...d,
    tab: has[d.tab] ? d.tab : (TABS_ORDER.find((t) => has[t]) ?? d.tab),
    spotVenue: has.spot?.id ?? "",
    lendVenue: has.lend?.id ?? "",
    perpVenue: has.perp?.id ?? "",
    spotType: takes(has.spot, d.spotType, SPOT_ORDER),
    lendType: takes(has.lend, d.lendType, LEND_ORDER),
    perpMode: takes(has.perp, d.perpMode, PERP_ORDER),
  };
}

/** The one construction path from the form to an Action; null while required fields are empty (nothing to preview). */
export function toAction(d: Draft): Action | null {
  const rationale = d.rationale.trim() ? { rationale: d.rationale.trim() } : {};
  if (d.tab === "spot" && d.spotType !== "swap") {
    const pair = d.lpPair.split("/");
    const [lowerPx, upperPx, amountUsd] = [d.lowerPx.trim(), d.upperPx.trim(), d.amountUsd.trim()];
    if (!d.spotVenue || pair.length !== 2 || !pair[0] || !pair[1] || !lowerPx || !upperPx || !amountUsd) return null;
    return { venue: d.spotVenue, type: d.spotType, pair: [pair[0], pair[1]], lowerPx, upperPx, amountUsd, ...rationale };
  }
  if (d.tab === "spot") {
    const amountIn = d.amountIn.trim();
    if (!d.spotVenue || !d.tokenIn || !d.tokenOut || !amountIn) return null;
    return { venue: d.spotVenue, type: "swap", tokenIn: d.tokenIn, tokenOut: d.tokenOut, amountIn, ...rationale };
  }
  if (d.tab === "lend") {
    if (!d.lendVenue || !d.asset) return null;
    // The schema still requires an amount for collateral; the adapter ignores it.
    if (d.lendType === "collateral") return { venue: d.lendVenue, type: "collateral", asset: d.asset, amount: "0", enabled: d.enabled, ...rationale };
    const amount = d.amount.trim();
    if (!amount) return null;
    return { venue: d.lendVenue, type: d.lendType, asset: d.asset, amount, ...rationale };
  }
  if (!d.perpVenue || !d.market) return null;
  if (d.perpMode === "leverage") return { venue: d.perpVenue, type: "leverage", market: d.market, leverage: Math.trunc(d.leverage), ...rationale };
  if (d.perpMode === "cancel") {
    const cloid = d.cloid.trim();
    return cloid ? { venue: d.perpVenue, type: "cancel", market: d.market, cloid, ...rationale } : null;
  }
  const size = d.size.trim();
  const price = d.price.trim();
  if (!size || (d.orderType !== "ioc" && !price)) return null;
  return {
    venue: d.perpVenue,
    type: "order",
    market: d.market,
    side: d.side,
    size,
    orderType: d.orderType,
    ...(d.orderType !== "ioc" ? { price } : {}),
    ...(d.reduceOnly ? { reduceOnly: true } : {}),
    ...rationale,
  };
}

/** The first typed field toAction still needs, as the main button says it; null once they are all filled. */
export function missingField(d: Draft): string | null {
  if (!venueOfDraft(d)) return "Waiting for a venue";
  if (d.tab === "spot" && d.spotType !== "swap") {
    const pair = d.lpPair.split("/");
    if (pair.length !== 2 || !pair[0] || !pair[1]) return "Pick a pair";
    if (!d.lowerPx.trim() || !d.upperPx.trim()) return "Enter a price range";
    return d.amountUsd.trim() ? null : "Enter an amount";
  }
  if (d.tab === "spot") return d.amountIn.trim() ? null : "Enter an amount";
  if (d.tab === "lend") return d.lendType === "collateral" || d.amount.trim() ? null : "Enter an amount";
  if (d.perpMode === "leverage") return null;
  if (d.perpMode === "cancel") return d.cloid.trim() ? null : "Choose an order to cancel";
  if (!d.size.trim()) return "Enter a size";
  return d.orderType === "ioc" || d.price.trim() ? null : "Enter a limit price";
}

/** Decimals a price is shown with, fixed per market so a ticking value keeps its width: a perp's own depth (6 − szDecimals), else cents, or six places under a dollar. */
export const pxDp = (px: number | null, szDecimals?: number): number => (szDecimals !== undefined ? Math.max(0, 6 - szDecimals) : px !== null && Math.abs(px) < 1 ? 6 : 2);

/** One price tick up or down under the perp rule (5 significant figures, at most 6 − szDecimals decimals). */
export function nudgePrice(px: string, dir: 1 | -1, szDecimals: number): string | null {
  const p = Number(px);
  if (!Number.isFinite(p) || p <= 0) return null;
  const intDigits = Math.max(1, Math.floor(Math.log10(p)) + 1);
  const step = 10 ** -Math.min(Math.max(0, 6 - szDecimals), Math.max(0, 5 - intDigits));
  const next = p + dir * step;
  return next > 0 ? roundPerpPx(next, szDecimals) : null;
}

/** Stable identity of a ticket: previews, execute gating and approvals are keyed on it. */
export const actionKey = (a: Action | null): string => (a ? JSON.stringify(a) : "");
/** The approval a held result for this exact action waits on; re-executing must present it, not ask again. */
export const heldApprovalId = (exec: { key: string; result: Pick<PipelineResult, "status" | "approvalId"> } | null, key: string): string | undefined =>
  exec?.key === key && exec.result.status === "needs-approval" ? exec.result.approvalId : undefined;

const DEC = /^\d+(?:\.\d+)?$/;

/**
 * Rewrites the ticket to the gate's `nearest` suggestion, or null when the text is not something a field can take
 * (e.g. "allowed pairs: USDC/WETH", "ETH, BTC", "lower leverage or size").
 */
export function applyNearest(d: Draft, nearest: string): Draft | null {
  const s = nearest.trim();
  let m = /^amountIn (\d+(?:\.\d+)?) ([A-Z0-9]{2,10}) would pass/.exec(s);
  if (m) return d.tab === "spot" && m[2] === d.tokenIn ? { ...d, amountIn: m[1] } : null;
  if (DEC.test(s)) return d.tab === "lend" && d.lendType !== "collateral" ? { ...d, amount: s } : null;
  m = /^size (\d+(?:\.\d+)?)$/.exec(s);
  if (m) return d.tab === "perp" && d.perpMode === "order" && Number(m[1]) > 0 ? { ...d, size: m[1] } : null;
  m = /^(?:set leverage to )?(\d+)x(?: first)?$/.exec(s);
  if (m) return d.tab === "perp" && Number(m[1]) >= 1 ? { ...d, perpMode: "leverage", leverage: Number(m[1]) } : null;
  return null;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const amt = (s: string) => (s === "max" ? "max" : fmtDecimal(s) === "—" ? s : fmtDecimal(s));

/** Button label that states the action: "Buy 0.5 ETH", "Swap 1,500 USDC → WETH", "Supply 1 WETH · Aave v3". */
export function actionLabel(a: Action, name: (venue: VenueId) => string = (v) => v): string {
  switch (a.type) {
    case "swap": return `Swap ${amt(a.amountIn)} ${a.tokenIn} → ${a.tokenOut}`;
    case "order": return `${cap(a.side)} ${amt(a.size)} ${a.market}${a.orderType === "ioc" ? " market" : ` @ ${amt(a.price ?? "")}`}${a.reduceOnly ? " · reduce" : ""}`;
    case "leverage": return `Set ${a.market} leverage ${a.leverage}×`;
    case "cancel": return `Cancel ${a.market} ${a.cloid.slice(0, 8)}…`;
    case "collateral": return `${a.enabled ? "Enable" : "Disable"} ${a.asset} collateral · ${name(a.venue)}`;
    case "lp-add": case "lp-remove": return `${a.type === "lp-add" ? "Add" : "Remove"} $${amt(a.amountUsd)} liquidity · ${a.pair.join("/")} ${amt(a.lowerPx)}–${amt(a.upperPx)}`;
    default: return `${cap(a.type)} ${amt(a.amount)} ${a.asset} · ${name(a.venue)}`;
  }
}

/** Reference prices in USD by symbol (HL mids); null when unknown. */
export type RefPx = (symbol: string) => number | null;
const REF: Record<string, string> = { WETH: "ETH", ETH: "ETH", WBTC: "BTC", BTC: "BTC" };
export const refSymbol = (s: string): string | null => (s === "USDC" ? "USDC" : (REF[s] ?? null));

/** Rough USD size of the ticket for the utilisation ghost; the preview's usdNotional replaces it when present. */
export function estimateUsd(d: Draft, px: RefPx, perpPx: number | null): number | null {
  const usd = (sym: string, qty: string) => {
    const q = Number(qty);
    const p = sym === "USDC" ? 1 : px(sym);
    return Number.isFinite(q) && q > 0 && p ? q * p : null;
  };
  if (d.tab === "spot" && d.spotType !== "swap") return usd("USDC", d.amountUsd.trim());
  if (d.tab === "spot") return usd(d.tokenIn, d.amountIn.trim());
  if (d.tab === "lend") return d.lendType === "collateral" ? 0 : usd(d.asset, d.amount.trim());
  if (d.perpMode !== "order") return 0;
  const q = Number(d.size.trim());
  const p = d.orderType === "ioc" ? perpPx : Number(d.price.trim()) || perpPx;
  return Number.isFinite(q) && q > 0 && p ? q * p : null;
}

/** Free-text palette commands that prefill the ticket. Prefill only: nothing executes from the palette. */
export function parseCommand(q: string): { title: string; patch: Partial<Draft> } | null {
  const s = q.trim();
  let m = /^(buy|sell|long|short)\s+(\d+(?:\.\d+)?)\s+([a-z0-9]{2,10})(?:\s+(?:@|at)\s*(\d+(?:\.\d+)?))?$/i.exec(s);
  if (m) {
    const side = /^(buy|long)$/i.test(m[1]) ? "buy" : "sell";
    const market = m[3].toUpperCase();
    const price = m[4] ?? "";
    return {
      title: `Ticket: ${side} ${m[2]} ${market}-PERP ${price ? `limit @ ${price}` : "market"}`,
      patch: { tab: "perp", perpMode: "order", side, size: m[2], market, orderType: price ? "limit" : "ioc", price, reduceOnly: false },
    };
  }
  m = /^swap\s+(\d+(?:\.\d+)?)\s+([a-z0-9]{2,10})\s+(?:to|for|->|→)\s+([a-z0-9]{2,10})$/i.exec(s);
  if (m) return { title: `Ticket: swap ${m[1]} ${m[2].toUpperCase()} → ${m[3].toUpperCase()}`, patch: { tab: "spot", spotType: "swap", amountIn: m[1], tokenIn: m[2].toUpperCase(), tokenOut: m[3].toUpperCase() } };
  // "on aave v4" names venue id aave-v4; an id that is not installed falls back to the first lending venue.
  m = /^(supply|withdraw|borrow|repay)\s+(\d+(?:\.\d+)?|max)\s+([a-z0-9]{2,10})(?:\s+on\s+([a-z0-9][a-z0-9 -]{1,31}))?$/i.exec(s);
  if (m) {
    const lendVenue = m[4]?.trim().toLowerCase().replace(/\s+/g, "-");
    const lendType = m[1].toLowerCase() as LendType;
    return { title: `Ticket: ${lendType} ${m[2]} ${m[3].toUpperCase()}${lendVenue ? ` on ${lendVenue}` : ""}`, patch: { tab: "lend", lendType, amount: m[2].toLowerCase(), asset: m[3].toUpperCase(), ...(lendVenue ? { lendVenue } : {}) } };
  }
  return null;
}

export type Scenario = { id: string; title: string; expect: string; build: (ctx: { oracle: number | null; szDecimals: number }) => Partial<Draft> | null };

/** Prefills that light the gates up on purpose; none of them executes. */
export const SCENARIOS: readonly Scenario[] = [
  { id: "swap-ok", title: "Swap 1,500 USDC → WETH", expect: "passes every check", build: () => ({ tab: "spot", spotType: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "1500" }) },
  { id: "swap-big", title: "Swap 20,000 USDC → WETH", expect: "per-trade cap, with the nearest size", build: () => ({ tab: "spot", spotType: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "20000" }) },
  { id: "swap-pair", title: "Swap 1,000 USDC → WBTC", expect: "pair not in the mandate", build: () => ({ tab: "spot", spotType: "swap", tokenIn: "USDC", tokenOut: "WBTC", amountIn: "1000" }) },
  {
    id: "perp-band",
    title: "Limit buy 5% above the oracle",
    expect: "outside the mandate price band",
    build: ({ oracle, szDecimals }) => (oracle ? { tab: "perp", perpMode: "order", side: "buy", orderType: "limit", size: (20 / oracle).toFixed(szDecimals), price: roundPerpPx(oracle * 1.05, szDecimals), reduceOnly: false } : null),
  },
  { id: "perp-lev", title: "Set leverage 10×", expect: "above the mandate's leverage cap", build: () => ({ tab: "perp", perpMode: "leverage", leverage: 10 }) },
  { id: "lend-borrow", title: "Borrow 50,000 USDC", expect: "borrow cap and the health-factor floor", build: () => ({ tab: "lend", lendType: "borrow", asset: "USDC", amount: "50000" }) },
];
