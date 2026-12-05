// Spot kit: exact-input swaps through any venue whose connector can quote, build and send. Standard checks: pair
// allow-list, pinned recipient, per-trade cap at the oracle price, quote deviation vs the oracle, minOut from the
// slippage cap, balance when the venue reports it; missing prices or quotes fail closed. LP stays simulation-only.
import type { ActorContext, Built, Position, Reconciled, SimOutcome, Submitted, SwapAction, VenueAdapter } from "../../core/types.ts";
import type { SpotLimits } from "../../core/mandate.ts";
import type { VenueContext } from "../types.ts";
import { amountOf, decimalsOf, limitsOf, need, no, ok, pinned, safeSnapshot, usdText } from "./common.ts";

export type SpotConnector<P = unknown> = {
  /** Tokens the venue trades. */
  tokens(): Promise<{ symbol: string; decimals: number }[]>;
  /** Independent USD oracle price, never the pool's own price. */
  price(token: string): Promise<number>;
  /** Executable exact-input quote: whole units of tokenOut. */
  quote(a: SwapAction): Promise<{ amountOut: number }>;
  /** Spendable balance in whole units; when present the kit checks it before building. */
  balance?(token: string): Promise<number>;
  build(a: SwapAction, bounds: { minAmountOut: number }, ctx: ActorContext): Promise<P>;
  simulate(payload: P, ctx: ActorContext): Promise<SimOutcome & { amountOut?: number }>;
  submit(payload: P, ctx: ActorContext): Promise<Submitted>;
  reconcile(sub: Submitted, payload: P, ctx: ActorContext): Promise<Reconciled>;
  /** Holdings for the portfolio view. */
  positions?(): Promise<{ token: string; amount: number; usd: number }[]>;
};

type Payload<P> = { inner: P; minAmountOut: number };
// Same cash set as core/portfolio.ts: holding these adds nothing to gross exposure.
const STABLE = new Set(["USD", "USDC", "USDT", "DAI"]);

export function spotVenue<P>(ctx: VenueContext, c: SpotConnector<P>): VenueAdapter<SwapAction> {
  const limits = (actx: ActorContext) => limitsOf<SpotLimits>(actx, ctx.id);
  // A fresh quote at build may be worse than the one gate 4 checked, so the oracle bound holds here too.
  const minOut = async (a: SwapAction, lim: SpotLimits) => {
    const [quote, pxIn, pxOut] = await Promise.all([c.quote(a), c.price(a.tokenIn), c.price(a.tokenOut)]);
    const oracleOut = (Number(a.amountIn) * need(pxIn, `${a.tokenIn} oracle price`)) / need(pxOut, `${a.tokenOut} oracle price`);
    return Math.max(need(quote.amountOut, "quote") * (1 - lim.max_slippage_bps / 10_000), oracleOut * (1 - lim.max_price_deviation_vs_oracle_bps / 10_000));
  };

  return {
    id: ctx.id,
    kind: "spot",
    label: ctx.label,
    env: ctx.env,
    types: ["swap"],

    async policy(a, actx) {
      const lim = limits(actx);
      if (!lim) return no(`${ctx.id} is not in the mandate`);
      if (a.tokenIn === a.tokenOut) return no("tokenIn and tokenOut are the same");
      if (!lim.pairs.some(([x, y]) => (x === a.tokenIn && y === a.tokenOut) || (x === a.tokenOut && y === a.tokenIn)))
        return no(`pair ${a.tokenIn}/${a.tokenOut} is not in the mandate`, `allowed pairs: ${lim.pairs.map((p) => p.join("/")).join(", ") || "none"}`);
      if (!pinned(a.recipient, ctx.account)) return no(`recipient ${a.recipient} is not the agent's own account (destinations are pinned)`);
      return ok(`pair ${a.tokenIn}/${a.tokenOut} is in the mandate, recipient pinned`);
    },

    async risk(a, actx) {
      const lim = limits(actx);
      if (!lim) return no(`${ctx.id} is not in the mandate`);
      const tokens = await c.tokens();
      const tIn = tokens.find((t) => t.symbol === a.tokenIn);
      const tOut = tokens.find((t) => t.symbol === a.tokenOut);
      if (!tIn || !tOut) return no(`${tIn ? a.tokenOut : a.tokenIn} is not traded on ${ctx.label}`);
      if (decimalsOf(a.amountIn) > tIn.decimals) return no(`${a.tokenIn} has ${tIn.decimals} decimals; ${a.amountIn} has more`);
      const amountIn = Number(a.amountIn);
      if (!(amountIn > 0)) return no("amount must be above zero");
      const [rawIn, rawOut] = await Promise.all([c.price(a.tokenIn), c.price(a.tokenOut)]);
      const pxIn = need(rawIn, `${a.tokenIn} oracle price`);
      const pxOut = need(rawOut, `${a.tokenOut} oracle price`);
      const usdIn = amountIn * pxIn;
      if (usdIn > lim.max_trade_usd) return no(`trade is ${usdText(usdIn)}, per-trade cap is ${usdText(lim.max_trade_usd)}`, `amountIn ${((amountIn * lim.max_trade_usd) / usdIn).toFixed(Math.min(tIn.decimals, 6))} ${a.tokenIn}`);
      if (c.balance) {
        const bal = amountOf(await c.balance(a.tokenIn), `${a.tokenIn} balance`);
        if (bal < amountIn) return no(`balance ${bal} ${a.tokenIn} is too low`);
      }
      const usdOut = need((await c.quote(a)).amountOut, "quote") * pxOut;
      const devBps = usdOut < usdIn ? ((usdIn - usdOut) / usdIn) * 10_000 : 0;
      if (devBps > lim.max_price_deviation_vs_oracle_bps) return no(`quote is ${devBps.toFixed(0)} bps worse than the oracle, mandate allows ${lim.max_price_deviation_vs_oracle_bps}`);
      // Selling into a stablecoin takes exposure off (an exit is never trapped at the gross cap); buying adds it.
      const exposureDeltaUsd = (STABLE.has(a.tokenOut) ? 0 : usdIn) - (STABLE.has(a.tokenIn) ? 0 : usdIn);
      return { ...ok(`${usdText(usdIn)} within the ${usdText(lim.max_trade_usd)} cap; quote ${devBps.toFixed(0)} bps from the oracle`), usdNotional: usdIn, exposureDeltaUsd };
    },

    async build(a, actx): Promise<Built> {
      const lim = limits(actx);
      if (!lim) throw new Error(`${ctx.id} is not in the mandate`);
      const minAmountOut = await minOut(a, lim);
      const payload: Payload<P> = { inner: await c.build(a, { minAmountOut }, actx), minAmountOut };
      return { venue: ctx.id, action: a, usdNotional: 0, summary: `swap ${a.amountIn} ${a.tokenIn} for at least ${minAmountOut} ${a.tokenOut} (-${lim.max_slippage_bps} bps), recipient pinned`, payload };
    },

    async simulate(b, actx) {
      const p = b.payload as Payload<P>;
      const r = await c.simulate(p.inner, actx);
      if (r.pass && r.amountOut !== undefined && !(r.amountOut >= p.minAmountOut)) return { pass: false, detail: `simulated output ${r.amountOut} is below minOut ${p.minAmountOut}` };
      return r;
    },

    submit: (b, actx) => c.submit((b.payload as Payload<P>).inner, actx),
    reconcile: (s, b, actx) => c.reconcile(s, (b.payload as Payload<P>).inner, actx),

    snapshot: () =>
      safeSnapshot(ctx, async () => {
        const rows = c.positions ? await c.positions() : [];
        const positions: Position[] = rows.map((r) => ({ venue: ctx.id, kind: "spot", label: r.token, asset: r.token, usd: amountOf(r.usd, `${r.token} value`), detail: { qty: r.amount } }));
        return { positions, equityUsd: positions.reduce((s, x) => s + x.usd, 0) };
      }),

    riskReducing: () => false,
  };
}
