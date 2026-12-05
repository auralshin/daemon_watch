// Hyperliquid venue adapter. Paper (default): live mainnet book, simulated isolated-margin account.
// Live: testnet only in this version, signed by the agent key; queries use the master address.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hex } from "viem";
import { z } from "zod";
import type { Action, ActorContext, Built, Clock, Env, GateOutcome, PerpCancelAction, PerpLeverageAction, PerpOrderAction, Position, Reconciled, SimOutcome, Submitted, VenueAdapter, VenueSnapshot } from "../../core/types.ts";
import { liquidationDistancePct } from "../../core/perp-math.ts";
import { EXPIRES_IN_MS, EXPIRY_SKEW_MS, RejectedByVenue, createExchange, type ItemStatus, type OrderWire } from "./exchange.ts";
import { createInfoClient, type Book, type InfoClient, type MarketCtx } from "./info.ts";
import { createPaperAccount, positionLiqDistancePct, positionLiqPx, walkBook, type PaperState, type PerpPosition } from "./paper.ts";
import { checkLeverage, checkOrder, planOrder, type AccountView, type HlLimits, type OrderPlan } from "./risk.ts";
import { cloidFor, type Network } from "./signing.ts";

export type HyperliquidDeps = {
  mode: "paper" | "live";
  network: Network;
  agentKey?: Hex;
  master?: Hex;
  clock: Clock;
  /** Test seams and overrides; all optional. */
  info?: InfoClient;
  fetch?: typeof fetch;
  paperEquityUsd?: number;
  noncePath?: string;
  /** Paper account file (balances, positions, orders, funding clock); without it the account lives in memory only. */
  paperStatePath?: string;
  sleep?: (ms: number) => Promise<void>;
};

/** Paper orders carry the cloid; live openOrders reports only the venue oid. */
export type OpenOrderView = { cloid?: string; oid?: number; market: string; side: "buy" | "sell"; px: number; size: number; reduceOnly?: boolean; placedAt?: number };
export type HyperliquidAdapter = VenueAdapter & {
  /** Paper: fill crossed resting orders, settle funding, liquidate. Live: no-op. Also runs on snapshot and submit. */
  poll(): Promise<void>;
  /** Dead man's switch backstop (cancels orders only). null clears it. */
  scheduleCancel(at: number | null): Promise<void>;
  openOrders(): Promise<OpenOrderView[]>;
};

type PerpAction = PerpOrderAction | PerpCancelAction | PerpLeverageAction;
type Payload =
  | { kind: "order"; plan: OrderPlan; wire: OrderWire }
  | { kind: "cancel"; market: string; asset: number; cloid: Hex }
  | { kind: "leverage"; market: string; asset: number; leverage: number };

const DEFAULT_NONCE_PATH = fileURLToPath(new URL("../../../data/hl-nonce", import.meta.url));

const num = z.number();
const PaperStateSchema = z.object({
  cash: num,
  positions: z.array(z.object({ market: z.string(), size: num, entryPx: num, margin: num, leverage: num, maxLeverage: num, fundingUsd: num })),
  orders: z.array(z.object({ cloid: z.string(), market: z.string(), side: z.enum(["buy", "sell"]), px: num, size: num, reduceOnly: z.boolean(), leverage: num, maxLeverage: num, placedAt: num })),
  leverage: z.array(z.tuple([z.string(), num])),
  marks: z.array(z.tuple([z.string(), num])),
  fundingHour: z.number().int(),
  cancelAt: num.optional(),
});

/** Undefined when there is no file yet; a damaged file stops the start rather than silently resetting the account. */
function loadPaperState(path: string): PaperState | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let parsed;
  try {
    parsed = PaperStateSchema.safeParse(JSON.parse(text));
  } catch {
    parsed = undefined;
  }
  if (!parsed?.success) throw new Error(`paper state ${path} is unreadable; fix it or delete it to start a fresh paper account`);
  return parsed.data;
}

function savePaperState(path: string, json: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, json, { mode: 0o600 });
  renameSync(tmp, path); // atomic: a crash mid-write never leaves half a file
}

function perp(a: Action): PerpAction {
  if (a.venue !== "hyperliquid" || (a.type !== "order" && a.type !== "cancel" && a.type !== "leverage")) throw new Error(`hyperliquid cannot handle ${a.venue} ${a.type}`);
  return a;
}

function limits(ctx: ActorContext): HlLimits {
  const hl = ctx.mandate.venues.hyperliquid;
  if (!hl) throw new Error("hyperliquid is not in the mandate");
  return hl;
}

export function createHyperliquidAdapter(deps: HyperliquidDeps): HyperliquidAdapter {
  const live = deps.mode === "live";
  if (live && deps.network === "mainnet") throw new Error("live Hyperliquid trading is testnet-only in this version; use HL_MODE=paper for mainnet data");
  if (live && (!deps.agentKey || !deps.master)) throw new Error("live Hyperliquid mode needs HL_AGENT_KEY and HL_MASTER");
  const env: Env = live ? "live" : "paper";
  // Paper trades against mainnet prices: testnet books are not representative.
  const info = deps.info ?? createInfoClient({ network: live ? deps.network : "mainnet", fetch: deps.fetch });
  const ex = live ? createExchange({ network: deps.network, agentKey: deps.agentKey!, clock: deps.clock, noncePath: deps.noncePath ?? DEFAULT_NONCE_PATH, fetch: deps.fetch }) : undefined;
  const master = deps.master?.toLowerCase() ?? "";
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const equityUsd = deps.paperEquityUsd ?? Number(process.env.HL_PAPER_EQUITY ?? 10_000);
  const paper = live ? undefined : createPaperAccount({ equityUsd, startedAt: deps.clock.now(), state: deps.paperStatePath ? loadPaperState(deps.paperStatePath) : undefined });
  let savedState = "";
  const persist = () => {
    if (!paper || !deps.paperStatePath) return;
    const json = JSON.stringify(paper.state());
    if (json === savedState) return;
    savePaperState(deps.paperStatePath, json);
    savedState = json;
  };
  const label = live ? `Hyperliquid ${deps.network} (live)` : "Hyperliquid (paper, mainnet data)";

  const leverageSet = new Map<string, number>();
  const isolatedAssets = new Set<number>();
  const liveStatus = new Map<string, ItemStatus>();
  // Last good asset index per market, so a cancel can still be built while market data is down.
  const knownAsset = new Map<string, number>();
  const marketInfo = async (m: string) => {
    const r = await info.market(m);
    knownAsset.set(m, r.index);
    return r;
  };
  let paperNonce = 0;
  const nextNonce = () => (ex ? ex.nextNonce() : (paperNonce = Math.max(deps.clock.now(), paperNonce + 1)));

  async function account(): Promise<AccountView> {
    if (paper) {
      return {
        position: (m) => paper.position(m),
        openOrderCount: paper.orders().length,
        pendingSize: (m, side) => paper.orders().filter((o) => o.market === m && o.side === side && !o.reduceOnly).reduce((t, o) => t + o.size, 0),
        availableUsd: paper.cash(),
        leverage: (m) => paper.leverage(m) ?? 1,
      };
    }
    const [st, open] = await Promise.all([info.clearinghouseState(master), info.openOrders(master)]);
    const positions = new Map<string, PerpPosition & { cross: boolean }>(
      st.positions.map((p) => [p.coin, { market: p.coin, size: p.szi, entryPx: p.entryPx, margin: p.marginUsed, leverage: p.leverage.value, maxLeverage: p.maxLeverage, fundingUsd: 0, cross: p.leverage.type === "cross" }]),
    );
    return {
      position: (m) => positions.get(m),
      openOrderCount: open.length,
      // openOrders has no reduce-only flag, so every same-side order counts: stricter, never looser.
      pendingSize: (m, side) => open.filter((o) => o.coin === m && (o.side === "B") === (side === "buy")).reduce((t, o) => t + o.sz, 0),
      availableUsd: st.withdrawable,
      leverage: (m) => leverageSet.get(m) ?? positions.get(m)?.leverage ?? 1,
    };
  }

  async function plan(a: PerpOrderAction, ctx: ActorContext): Promise<OrderPlan> {
    const [market, mctx, book] = await Promise.all([marketInfo(a.market), info.marketCtx(a.market), info.l2Book(a.market)]);
    const p = planOrder(a, market, mctx, book, limits(ctx));
    if ("error" in p) throw new Error(p.error);
    return p;
  }

  async function poll(): Promise<void> {
    if (!paper) return;
    const markets = new Set([...paper.positions().map((p) => p.market), ...paper.orders().map((o) => o.market)]);
    const withOrders = new Set(paper.orders().map((o) => o.market));
    const ctxs: Record<string, MarketCtx> = {};
    const books: Record<string, Book> = {};
    await Promise.all([...markets].map(async (m) => {
      ctxs[m] = await info.marketCtx(m);
      if (withOrders.has(m)) books[m] = await info.l2Book(m);
    }));
    paper.sync({ t: deps.clock.now(), ctxs, books });
    persist();
  }

  const adapter: HyperliquidAdapter = {
    id: "hyperliquid",
    kind: "perp",
    label,
    env,
    types: ["order", "cancel", "leverage"] as const,

    async policy(raw, ctx): Promise<GateOutcome> {
      const a = perp(raw);
      const hl = limits(ctx);
      // Cancels stay open for any market so orders left over from an older mandate can still be pulled.
      if (a.type === "cancel") return { pass: true, detail: `cancel ${a.cloid} on ${a.market}` };
      if (!hl.markets.includes(a.market)) return { pass: false, detail: `${a.market} is not an allowed market`, nearest: hl.markets.join(", ") };
      const m = await marketInfo(a.market);
      if (m.delisted) return { pass: false, detail: `${a.market} is delisted` };
      return { pass: true, detail: `${a.market} perp (asset ${m.index}) is in the mandate` };
    },

    async risk(raw, ctx) {
      const a = perp(raw);
      if (a.type === "cancel") return { pass: true, detail: "cancels reduce risk", usdNotional: 0 };
      if (a.type === "leverage") {
        const [m, mctx, acct] = await Promise.all([marketInfo(a.market), info.marketCtx(a.market), account()]);
        return checkLeverage(a, m, mctx, acct, limits(ctx));
      }
      const [p, acct] = await Promise.all([plan(a, ctx), account()]);
      return checkOrder(p, acct, limits(ctx));
    },

    async build(raw, ctx): Promise<Built> {
      const a = perp(raw);
      if (a.type === "cancel") {
        const asset = await marketInfo(a.market).then(
          (m) => m.index,
          (e) => knownAsset.get(a.market) ?? Promise.reject(e),
        );
        return { venue: "hyperliquid", action: a, usdNotional: 0, summary: `cancelByCloid asset ${asset} ${a.cloid}`, payload: { kind: "cancel", market: a.market, asset, cloid: a.cloid as Hex } satisfies Payload };
      }
      const m = await marketInfo(a.market);
      if (a.type === "leverage") {
        return { venue: "hyperliquid", action: a, usdNotional: 0, summary: `updateLeverage asset ${m.index} isolated ${a.leverage}x`, payload: { kind: "leverage", market: a.market, asset: m.index, leverage: a.leverage } satisfies Payload };
      }
      const p = await plan(a, ctx);
      const wire: OrderWire = { a: m.index, b: p.side === "buy", p: p.pxWire, s: p.sizeWire, r: p.reduceOnly, t: { limit: { tif: p.tif } } };
      const rounded = p.sizeWire !== a.size ? ` (size rounded from ${a.size})` : "";
      return {
        venue: "hyperliquid",
        action: a,
        usdNotional: p.size * p.px,
        summary: `${p.side} ${p.sizeWire} ${a.market} ${p.tif} limit ${p.pxWire}${p.reduceOnly ? " reduce-only" : ""}, asset ${m.index}${rounded}`,
        payload: { kind: "order", plan: p, wire } satisfies Payload,
      };
    },

    async simulate(b): Promise<SimOutcome> {
      const pl = b.payload as Payload;
      if (pl.kind === "cancel") {
        if (paper) return paper.hasOrder(pl.cloid) ? { pass: true, detail: `order ${pl.cloid} is open` } : { pass: false, detail: `no open order with cloid ${pl.cloid}` };
        const st = await info.orderStatus(master, pl.cloid).catch(() => undefined);
        if (!st) return { pass: true, detail: `could not confirm ${pl.cloid} is open; cancelling anyway because a cancel only reduces risk` };
        return st.status === "open" ? { pass: true, detail: `order ${pl.cloid} is open` } : { pass: false, detail: `order ${pl.cloid} is ${st.status}, not open` };
      }
      if (pl.kind === "leverage") return { pass: true, detail: `${pl.market} would be isolated ${pl.leverage}x` };
      const p = pl.plan;
      if (p.tif === "Alo" && p.marketable) return { pass: false, detail: "post-only order would cross the book" };
      if (!p.marketable) return { pass: true, detail: `rests ${p.sizeWire} at ${p.pxWire}; fills when the market trades through it`, expected: { restingSz: p.size, px: p.px } };
      const w = walkBook(p.side === "buy" ? p.book.asks : p.book.bids, p.side, p.size, p.px);
      if (!(w.filled > 0)) return { pass: false, detail: `no liquidity inside the protected limit ${p.pxWire}` };
      const slip = (Math.abs(w.avgPx / p.mid - 1) * 10_000).toFixed(1);
      const rest = p.tif === "Ioc" ? "rest cancelled" : "rest rests";
      return {
        pass: true,
        detail: `expected fill ${w.filled}/${p.size} at avg ${w.avgPx.toFixed(4)} (${slip} bps from mid)${w.filled < p.size ? `, ${rest}` : ""}`,
        expected: { filledSz: w.filled, avgPx: w.avgPx, slippageBps: Number(slip) },
      };
    },

    async submit(b, ctx): Promise<Submitted> {
      const pl = b.payload as Payload;
      if (pl.kind === "cancel") {
        if (paper) {
          paper.cancel(pl.cloid);
          persist();
        } else liveStatus.set(pl.cloid, await ex!.cancelByCloid(pl.asset, pl.cloid));
        return { ref: pl.cloid };
      }
      if (pl.kind === "leverage") {
        if (paper) {
          await poll(); // fresh mark for the margin-release check
          paper.setLeverage(pl.market, pl.leverage);
          persist();
        } else {
          await ex!.updateLeverage(pl.asset, pl.leverage);
          isolatedAssets.add(pl.asset);
        }
        leverageSet.set(pl.market, pl.leverage);
        return { ref: `leverage:${pl.market}:${pl.leverage}` };
      }
      const p = pl.plan;
      if (ex && !isolatedAssets.has(pl.wire.a)) {
        await ex.updateLeverage(pl.wire.a, (await account()).leverage(p.market.name));
        isolatedAssets.add(pl.wire.a);
      }
      const nonce = nextNonce();
      const cloid = cloidFor({ type: "order", orders: [pl.wire], grouping: "na" }, nonce);
      if (paper) {
        await poll();
        const book = await info.l2Book(p.market.name);
        const lev = paper.leverage(p.market.name) ?? 1;
        paper.placeOrder({ cloid, market: p.market.name, side: p.side, size: p.size, px: p.px, tif: p.tif, reduceOnly: p.reduceOnly, leverage: lev, maxLeverage: p.market.maxLeverage, book, t: deps.clock.now() });
        persist();
        return { ref: cloid };
      }
      const expiresAfter = deps.clock.now() + EXPIRES_IN_MS;
      try {
        liveStatus.set(cloid, await ex!.order({ ...pl.wire, c: cloid }, nonce, expiresAfter));
      } catch (e) {
        if (e instanceof RejectedByVenue) throw e;
        // Outcome unknown: wait until the venue must have accepted or dropped it, then one lookup is final.
        await sleep(Math.max(0, expiresAfter + EXPIRY_SKEW_MS - deps.clock.now()));
        const st = await info.orderStatus(master, cloid).catch(() => ({ status: "unknownOid" }));
        if (st.status === "unknownOid") throw new Error(`order ${cloid} not confirmed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return { ref: cloid };
    },

    async reconcile(s, b): Promise<Reconciled> {
      const pl = b.payload as Payload;
      if (pl.kind === "leverage") return { pass: true, detail: `${pl.market} set to isolated ${pl.leverage}x` };
      if (pl.kind === "cancel") {
        if (paper) return paper.hasOrder(pl.cloid) ? { pass: false, detail: `order ${pl.cloid} is still open` } : { pass: true, detail: `order ${pl.cloid} cancelled` };
        const st = liveStatus.get(pl.cloid);
        return st === "success" ? { pass: true, detail: `order ${pl.cloid} cancelled` } : { pass: false, detail: `cancel failed: ${typeof st === "object" ? st.error : "no status"}` };
      }
      if (paper) {
        const r = paper.result(s.ref);
        if (!r) return { pass: false, detail: `no paper result for ${s.ref}` };
        if (r.status === "rejected") return { pass: false, detail: `paper venue rejected: ${r.error}` };
        const fill = { cloid: r.cloid, status: r.status, filledSz: r.filledSz, restingSz: r.restingSz, feeUsd: Number(r.feeUsd.toFixed(6)), ...(r.avgPx !== undefined ? { avgPx: Number(r.avgPx.toPrecision(12)) } : {}) };
        const filled = r.filledSz > 0 ? `filled ${r.filledSz} at ${r.avgPx?.toFixed(4)}, fee $${r.feeUsd.toFixed(4)}` : "";
        const rest = r.restingSz > 0 ? `resting ${r.restingSz} at ${pl.plan.pxWire}` : "";
        return { pass: true, detail: `paper ${[filled, rest].filter(Boolean).join("; ")} (cloid ${r.cloid})`, fill };
      }
      const item = liveStatus.get(s.ref);
      if (item && typeof item === "object" && item.error) return { pass: false, detail: `venue rejected: ${item.error}` };
      const st = await info.orderStatus(master, s.ref);
      if (st.status === "unknownOid") return { pass: false, detail: `venue has no order ${s.ref}` };
      const fill: Record<string, string | number> = { cloid: s.ref, status: st.status };
      if (item && typeof item === "object" && item.filled) Object.assign(fill, { filledSz: Number(item.filled.totalSz), avgPx: Number(item.filled.avgPx), oid: item.filled.oid });
      if (item && typeof item === "object" && item.resting) fill.oid = item.resting.oid;
      // Plain "canceled" is an IOC remainder; rejections and system cancels (marginCanceled, ...) are failures.
      const failed = /rejected/i.test(st.status) || /.Canceled$/.test(st.status);
      return { pass: !failed, detail: `venue order ${s.ref} is ${st.status}`, fill };
    },

    async snapshot(): Promise<VenueSnapshot> {
      const base = { venue: "hyperliquid" as const, env, label };
      if (paper) {
        let error: string | undefined;
        try {
          await poll();
        } catch (e) {
          error = `market data unavailable, using last marks: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
        }
        const positions: Position[] = [];
        let gross = 0;
        let nearest = Number.POSITIVE_INFINITY;
        for (const p of paper.positions()) {
          const mark = paper.mark(p.market) ?? p.entryPx;
          const usd = p.size * mark;
          const liqPx = positionLiqPx(p, mark);
          const dist = positionLiqDistancePct(p, mark);
          gross += Math.abs(usd);
          nearest = Math.min(nearest, dist);
          positions.push(position(p.market, usd, { size: p.size, entryPx: p.entryPx, markPx: mark, liquidationPx: liqPx, leverage: p.leverage, marginUsd: p.margin, unrealizedPnlUsd: p.size * (mark - p.entryPx), fundingUsd: p.fundingUsd }));
        }
        const equity = paper.equity();
        return { ...base, positions, equityUsd: equity, ...finite(equity > 0 ? gross / equity : Number.NaN, nearest), ...(error ? { error } : {}) };
      }
      try {
        const st = await info.clearinghouseState(master);
        const positions: Position[] = [];
        let gross = 0;
        let nearest = Number.POSITIVE_INFINITY;
        for (const p of st.positions) {
          const mark = (await info.marketCtx(p.coin)).markPx;
          const usd = p.szi * mark;
          gross += Math.abs(usd);
          if (p.liquidationPx !== null) nearest = Math.min(nearest, liquidationDistancePct(mark, p.liquidationPx, p.szi > 0 ? 1 : -1));
          positions.push(position(p.coin, usd, { size: p.szi, entryPx: p.entryPx, markPx: mark, liquidationPx: p.liquidationPx ?? "none", leverage: p.leverage.value, marginMode: p.leverage.type, marginUsd: p.marginUsed }));
        }
        return { ...base, positions, equityUsd: st.accountValue, ...finite(st.accountValue > 0 ? gross / st.accountValue : Number.NaN, nearest) };
      } catch (e) {
        return { ...base, positions: [], error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
      }
    },

    riskReducing(raw) {
      return raw.venue === "hyperliquid" && (raw.type === "cancel" || (raw.type === "order" && raw.reduceOnly === true));
    },

    poll,

    async scheduleCancel(at) {
      if (at !== null && at < deps.clock.now() + 5_000) throw new Error("scheduleCancel time must be at least 5s ahead");
      if (paper) {
        paper.scheduleCancel(at);
        persist();
      } else await ex!.scheduleCancel(at);
    },

    async openOrders() {
      if (paper) return paper.orders().map((o) => ({ cloid: o.cloid, market: o.market, side: o.side, px: o.px, size: o.size, reduceOnly: o.reduceOnly, placedAt: o.placedAt }));
      const open = await info.openOrders(master);
      return open.map((o) => ({ oid: o.oid, market: o.coin, side: o.side === "B" ? "buy" : "sell", px: o.limitPx, size: o.sz }));
    },
  };
  return adapter;
}

/** Infinity and NaN become null over JSON, so the optional fields are left out instead. */
function finite(leverage: number, liquidationDistancePct: number): Pick<VenueSnapshot, "leverage" | "liquidationDistancePct"> {
  return { ...(Number.isFinite(leverage) ? { leverage } : {}), ...(Number.isFinite(liquidationDistancePct) ? { liquidationDistancePct } : {}) };
}

function position(market: string, usd: number, detail: Position["detail"]): Position {
  return { venue: "hyperliquid", kind: "perp", label: `${market}-PERP ${usd >= 0 ? "long" : "short"}`, asset: market, usd, detail };
}
