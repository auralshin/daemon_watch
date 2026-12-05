// Uniswap v4 USDC/WETH on simulated prices. Swaps pay the pool fee and constant-product impact
// against a virtual depth; LP positions use the closed-form concentrated-liquidity value,
// accrue fees while in range and report LVR (sigma^2/8 of value per year at full range).
import type { ActorContext, Env, LpAction, SwapAction, VenueAdapter, VenueId } from "../../core/types.ts";
import type { SpotLimits } from "../../core/mandate.ts";
import { limitsOf, pinned } from "../../sdk/kits/common.ts";
import type { Bar, SimPosition } from "../types.ts";
import { YEAR_MS } from "../data/synthetic.ts";
import type { Market } from "../market.ts";
import { DEFAULT_SIM_VENUES, dec, no, ok, snapshotOf, usd, type Fill, type Ledger, type SimVenue } from "./common.ts";

type AmmAction = SwapAction | LpAction;
type Lp = { pa: number; pb: number; L: number; entryPx: number; costUsd: number; feesUsd: number };

/** Pool fee tier 500 pips (deployments/31337.json). */
export const POOL_FEE = 0.0005;
/** Virtual in-range depth per side, live-like for the mainnet 5 bps pool. */
const DEPTH_USD = 3e7;
/** Fee APR a full-range position would earn; concentrated ranges earn it times their capital efficiency. */
const FULL_RANGE_FEE_APR = 0.04;

/** Token amounts per unit of liquidity at price P in [pa, pb] (Uniswap v3 whitepaper 6.29-6.30). */
export function lpUnit(P: number, pa: number, pb: number): { x: number; y: number; v: number } {
  const sp = Math.sqrt(Math.min(Math.max(P, pa), pb)), sa = Math.sqrt(pa), sb = Math.sqrt(pb);
  const x = 1 / sp - 1 / sb, y = sp - sa;
  return { x, y, v: x * P + y };
}

/** LVR as a fraction of position value per year (Milionis et al.); sigma^2/8 at full range, 0 out of range. */
export function lvrRate(sigma: number, P: number, pa: number, pb: number): number {
  if (P <= pa || P >= pb) return 0;
  const sp = Math.sqrt(P);
  return (sigma * sigma * sp) / (4 * (2 * sp - Math.sqrt(pa) - P / Math.sqrt(pb)));
}

const efficiency = (pa: number, pb: number) => 1 / (1 - (pa / pb) ** 0.25);
const PAIR = new Set(["USDC", "WETH"]);
const isPair = (a: string, b: string) => a !== b && PAIR.has(a) && PAIR.has(b);

export type SimAmm = SimVenue<AmmAction>;

export function createSimAmm(d: { market: Market; ledger: Ledger; impactMult?: number; env?: Env; id?: VenueId }): SimAmm {
  const env = d.env ?? "sim";
  const id = d.id ?? DEFAULT_SIM_VENUES.spot;
  const limits = (ctx: ActorContext) => limitsOf<SpotLimits>(ctx, id);
  const lps: Lp[] = [];
  let lastFill: Fill | undefined;

  /** Pool price of WETH in USDC: arbitraged to the market, so a USDC depeg lifts it. */
  const poolPx = () => d.market.price("WETH") / d.market.price("USDC");
  const lpValueUsd = (p: Lp) => p.L * lpUnit(poolPx(), p.pa, p.pb).v * d.market.price("USDC");
  const walletUsd = () => [...d.ledger.tokens].reduce((s, [token, t]) => s + t.qty * d.market.price(token), 0);
  const findLp = (pa: number, pb: number) => lps.find((p) => Math.abs(p.pa - pa) <= 1e-9 * pa && Math.abs(p.pb - pb) <= 1e-9 * pb);

  function quoteSwap(a: SwapAction) {
    if (!isPair(a.tokenIn, a.tokenOut)) throw new Error(`no simulated pool for ${a.tokenIn}/${a.tokenOut}`);
    const amountIn = Number(a.amountIn);
    const P = poolPx();
    const k = d.impactMult ?? 1;
    const depthUsdc = (DEPTH_USD * d.market.overlay().depthMult) / d.market.price("USDC");
    const inLessFee = amountIn * (1 - POOL_FEE);
    let out: number;
    if (a.tokenIn === "USDC") out = k === 0 ? inLessFee / P : ((depthUsdc / k / P) * inLessFee) / (depthUsdc / k + inLessFee);
    else out = k === 0 ? inLessFee * P : ((depthUsdc / k) * inLessFee) / (depthUsdc / k / P + inLessFee);
    const execPx = a.tokenIn === "USDC" ? inLessFee / out : out / inLessFee;
    const impactBps = (Math.abs(execPx - P) / P) * 10_000;
    const usdIn = amountIn * d.market.price(a.tokenIn);
    return { amountIn, out, execPx, impactBps, usdIn, feeUsd: usdIn * POOL_FEE };
  }

  function check(a: AmmAction): string | undefined {
    if (a.type === "swap") {
      const q = quoteSwap(a);
      if (!(q.amountIn > 0)) return "amountIn must be positive";
      if (a.tokenIn === "USDC" && q.amountIn > d.ledger.cash + 1e-9) return `insufficient cash: need ${usd(q.usdIn)}`;
      if (a.tokenIn === "WETH" && q.amountIn > d.ledger.balance("WETH") + 1e-12) return `insufficient WETH: have ${dec(d.ledger.balance("WETH"))}`;
      return undefined;
    }
    if (!isPair(a.pair[0], a.pair[1])) return `no simulated pool for ${a.pair.join("/")}`;
    const pa = Number(a.lowerPx), pb = Number(a.upperPx), amt = Number(a.amountUsd);
    if (!(pa > 0 && pb > pa)) return "need 0 < lowerPx < upperPx";
    if (!(amt > 0)) return "amountUsd must be positive";
    if (a.type === "lp-add") return amt / d.market.price("USDC") > d.ledger.cash + 1e-9 ? `insufficient cash: need ${usd(amt)}` : undefined;
    return findLp(pa, pb) ? undefined : `no LP position in range ${a.lowerPx}-${a.upperPx}`;
  }

  function apply(a: AmmAction): Fill {
    if (a.type === "swap") {
      const q = quoteSwap(a);
      d.ledger.feesUsd += q.feeUsd;
      d.ledger.fill(q.usdIn);
      if (a.tokenIn === "USDC") {
        d.ledger.cash -= q.amountIn;
        d.ledger.addToken("WETH", q.out, q.usdIn);
        return { px: q.execPx, size: q.out, usd: q.usdIn, fee: q.feeUsd };
      }
      const proceeds = q.out * d.market.price("USDC");
      d.ledger.closed.push(proceeds - d.ledger.takeToken("WETH", q.amountIn));
      d.ledger.cash += q.out;
      return { px: q.execPx, size: q.amountIn, usd: q.usdIn, fee: q.feeUsd };
    }
    const pa = Number(a.lowerPx), pb = Number(a.upperPx), amt = Number(a.amountUsd);
    d.ledger.fill(amt);
    if (a.type === "lp-add") {
      const P = poolPx();
      const L = amt / d.market.price("USDC") / lpUnit(P, pa, pb).v;
      const p = findLp(pa, pb);
      if (p) {
        p.L += L;
        p.costUsd += amt;
      } else lps.push({ pa, pb, L, entryPx: P, costUsd: amt, feesUsd: 0 });
      d.ledger.cash -= amt / d.market.price("USDC");
      return { px: P, size: L, usd: amt, fee: 0 };
    }
    const p = findLp(pa, pb)!;
    const value = lpValueUsd(p) + p.feesUsd;
    const frac = amt >= value * (1 - 1e-9) ? 1 : amt / value;
    d.ledger.cash += (frac * value) / d.market.price("USDC");
    d.ledger.closed.push(frac * (value - p.costUsd));
    if (frac === 1) lps.splice(lps.indexOf(p), 1);
    else {
      p.L *= 1 - frac;
      p.costUsd *= 1 - frac;
      p.feesUsd *= 1 - frac;
    }
    return { px: poolPx(), size: frac, usd: frac * value, fee: 0 };
  }

  // As live (venues/uniswap-v4.ts): no swap counts as risk-reducing, so the breaker blocks a WETH sale too.
  const reduces = (a: AmmAction) => a.type === "lp-remove";

  const adapter: VenueAdapter<AmmAction> = {
    id,
    kind: "spot",
    label: `Uniswap v4 (${env})`,
    env,
    types: ["swap", "lp-add", "lp-remove"],
    async policy(a, ctx) {
      const m = limits(ctx);
      if (!m) return no(`${id} is not in the mandate`);
      // The sim account has no address, so any recipient is foreign.
      if (a.type === "swap" && !pinned(a.recipient, undefined)) return no(`recipient ${a.recipient} is not the agent's own account (destinations are pinned)`);
      const [x, y] = a.type === "swap" ? [a.tokenIn, a.tokenOut] : a.pair;
      if (!m.pairs.some(([p, q]) => (p === x && q === y) || (p === y && q === x))) return no(`${x}/${y} is not an allowed pair`, `allowed: ${m.pairs.map((p) => p.join("/")).join(", ")}`);
      if (a.type === "lp-remove") return ok("lp-remove in scope");
      // GuardHook enforces the cap on-chain for every swap.
      const value = a.type === "swap" ? Number(a.amountIn) * d.market.price(a.tokenIn) : Number(a.amountUsd);
      if (value > m.max_trade_usd) return no(`${usd(value)} is above the ${usd(m.max_trade_usd)} per-trade cap`, a.type === "swap" ? `amountIn up to ${dec(m.max_trade_usd / d.market.price(a.tokenIn))}` : `amountUsd up to ${m.max_trade_usd}`);
      return ok(`${a.type} ${x}/${y} in scope`);
    },
    async risk(a, ctx) {
      const m = limits(ctx)!;
      const oracle = d.market.oracle("WETH");
      if (oracle.stale) throw new Error("WETH oracle is stale");
      // GuardHook compares the pool price in USDC with the USD oracle, so a depeg or a bad pool shows up here.
      const dev = (Math.abs(poolPx() - oracle.px) / oracle.px) * 10_000;
      const notional = a.type === "swap" ? Number(a.amountIn) * d.market.price(a.tokenIn) : Number(a.amountUsd);
      if (dev > m.max_price_deviation_vs_oracle_bps && !reduces(a)) return no(`pool price is ${dev.toFixed(0)} bps from the oracle, limit ${m.max_price_deviation_vs_oracle_bps} bps`);
      return { ...ok(`pool vs oracle ${dev.toFixed(1)} bps`), usdNotional: notional };
    },
    async build(a) {
      if (a.type !== "swap") return { venue: id, action: a, usdNotional: Number(a.amountUsd), summary: `${a.type} ${a.lowerPx}-${a.upperPx} ${a.amountUsd} USD`, payload: a };
      const q = quoteSwap(a);
      return { venue: id, action: a, usdNotional: q.usdIn, summary: `swap ${a.amountIn} ${a.tokenIn} for ~${dec(q.out)} at ${q.execPx.toFixed(2)} (impact ${q.impactBps.toFixed(1)} bps)`, payload: a };
    },
    async simulate(b, ctx) {
      const a = b.payload as AmmAction;
      const err = check(a);
      if (err) return { pass: false, detail: err };
      if (a.type === "swap") {
        const q = quoteSwap(a);
        const cap = limits(ctx)?.max_slippage_bps ?? Number.POSITIVE_INFINITY;
        if (q.impactBps > cap) return { pass: false, detail: `price impact ${q.impactBps.toFixed(1)} bps, cap ${cap} bps` };
        return { pass: true, detail: `out ~${dec(q.out)}, impact ${q.impactBps.toFixed(1)} bps`, expected: { out: q.out } };
      }
      return { pass: true, detail: "pool checks pass" };
    },
    async submit(b) {
      const err = check(b.payload as AmmAction);
      if (err) throw new Error(err);
      lastFill = apply(b.payload as AmmAction);
      return { ref: `sim-uniswap-${b.action.type}` };
    },
    async reconcile() {
      const f = lastFill;
      lastFill = undefined;
      return f ? { pass: true, detail: `filled ${dec(f.size)} at ${f.px.toFixed(2)}`, fill: { ...f } } : { pass: true, detail: "applied" };
    },
    async snapshot() {
      return snapshotOf({ id, kind: "spot", label: adapter.label, env }, venue);
    },
    riskReducing: reduces,
  };

  const venue: SimAmm = {
    adapter,
    direct(a) {
      try {
        const err = check(a);
        return err ? { ok: false, detail: err } : { ok: true, detail: "applied", fill: apply(a) };
      } catch (e) {
        return { ok: false, detail: (e as Error).message };
      }
    },
    intrabar: (_bar: Bar) => [],
    accrue(dtMs) {
      if (!lps.length) return;
      const P = poolPx(), y = dtMs / YEAR_MS, sigma = d.market.volAnn();
      for (const p of lps) {
        if (P <= p.pa || P >= p.pb) continue;
        const v = lpValueUsd(p);
        const fee = v * FULL_RANGE_FEE_APR * efficiency(p.pa, p.pb) * y;
        p.feesUsd += fee;
        d.ledger.lpFeesUsd += fee;
        d.ledger.lvrUsd += v * lvrRate(sigma, P, p.pa, p.pb) * y;
      }
    },
    equity: () => walletUsd() + lps.reduce((s, p) => s + lpValueUsd(p) + p.feesUsd, 0),
    gross: () => walletUsd() + lps.reduce((s, p) => s + lpValueUsd(p), 0),
    // The token wallet is reported here (venue uniswap-v4, market = token), where swaps put it.
    positions: (): SimPosition[] => [
      ...[...d.ledger.tokens].map(([token, t]) => ({ market: token, venue: id, size: t.qty, entryPx: t.cost / t.qty, usd: t.qty * d.market.price(token) })),
      ...lps.map((p) => ({ market: `LP ${p.pa}-${p.pb}`, venue: id, size: p.L, entryPx: p.entryPx, usd: lpValueUsd(p) + p.feesUsd })),
    ],
  };
  return venue;
}
