// Aave v3 and v4 on simulated prices: interest accrual, health factor via core/lending-math,
// and liquidation (v3 close factor and static bonus; v4 target HF and Dutch-auction bonus).
import type { ActorContext, Env, LendingAction, VenueAdapter, VenueId } from "../../core/types.ts";
import type { LendingLimits } from "../../core/mandate.ts";
import { limitsOf, pinned } from "../../sdk/kits/common.ts";
import { healthFactor, maxAdditionalBorrowUsd, v3CloseFactor, v4DebtToTarget, v4LiquidationBonusBps, type CollateralLeg } from "../../core/lending-math.ts";
import type { Bar, SimPosition } from "../types.ts";
import { YEAR_MS } from "../data/synthetic.ts";
import { baseOf, isStable, type Market } from "../market.ts";
import { dec, no, ok, snapshotOf, usd, type Fill, type Ledger, type SimVenue, type VenueFill } from "./common.ts";

type Version = "aave-v3" | "aave-v4";
/** factorBps: v3 liquidation threshold or v4 collateral factor. bonusBps: v3 bonus or v4 max bonus. */
type Reserve = { ltvBps: number; factorBps: number; bonusBps: number; borrowable: boolean; borrowApr: number; supplyApr: number };

/** v3 rate strategy: base + slope1 below optimal utilisation, + slope2 above it; supply = borrow x U x (1 - reserve factor). */
function rates(u: number, opt: number, s1: number, s2: number, rf: number): { borrowApr: number; supplyApr: number } {
  const b = u <= opt ? (s1 * u) / opt : s1 + (s2 * (u - opt)) / (1 - opt);
  return { borrowApr: b, supplyApr: b * u * (1 - rf) };
}

// Live-like parameters. v3: Ethereum Core market values from memory, not read on-chain.
// v4: Main Spoke collateral factors and max bonus read on-chain (docs/research/aave-v4.md); rates assumed.
export const RESERVES: Record<Version, Record<string, Reserve>> = {
  "aave-v3": {
    WETH: { ltvBps: 8050, factorBps: 8300, bonusBps: 10500, borrowable: true, ...rates(0.8, 0.9, 0.027, 0.8, 0.15) },
    USDC: { ltvBps: 7500, factorBps: 7800, bonusBps: 10450, borrowable: true, ...rates(0.85, 0.92, 0.065, 0.6, 0.1) },
    WBTC: { ltvBps: 7300, factorBps: 7800, bonusBps: 10500, borrowable: true, ...rates(0.3, 0.8, 0.04, 3, 0.5) },
  },
  "aave-v4": {
    WETH: { ltvBps: 8400, factorBps: 8400, bonusBps: 10555, borrowable: true, borrowApr: 0.0191, supplyApr: 0.0191 * 0.8 * 0.9 },
    USDC: { ltvBps: 0, factorBps: 0, bonusBps: 10000, borrowable: true, ...rates(0.85, 0.92, 0.065, 0.6, 0.1) },
    WBTC: { ltvBps: 8500, factorBps: 8500, bonusBps: 10555, borrowable: true, ...rates(0.3, 0.8, 0.04, 3, 0.5) },
  },
};
/** v4 Main Spoke liquidation config (on-chain): target HF 1.24, max bonus at HF 0.9, bonus factor 90%. */
const V4_TARGET_HF = 1.24, V4_HF_MAX_BONUS = 0.9, V4_BONUS_FACTOR = 9000;
const V3_FULL_CLOSE_BELOW_USD = 2000, V4_DUST_USD = 1000;

export type SimLending = SimVenue<LendingAction> & { healthFactor(): number };

/** version picks the protocol model; id (default: the version) is the venue id it trades under. */
export function createSimLending(d: { version: Version; market: Market; ledger: Ledger; env?: Env; id?: VenueId }): SimLending {
  const env = d.env ?? "sim";
  const id = d.id ?? d.version;
  const limits = (ctx: ActorContext) => limitsOf<LendingLimits>(ctx, id);
  const res = RESERVES[d.version];
  const supplied = new Map<string, number>();
  const debt = new Map<string, number>();
  const collateral = new Set<string>();
  let lastFill: Fill | undefined;

  const reserve = (asset: string) => {
    const r = res[asset];
    if (!r) throw new Error(`${asset} is not a reserve on simulated ${d.version}`);
    return r;
  };
  type Px = (asset: string) => number;
  const oraclePx: Px = (a) => d.market.lendingOracle(a).px;
  const legs = (px: Px, s = supplied, c = collateral): CollateralLeg[] => [...c].filter((a) => (s.get(a) ?? 0) > 0).map((a) => ({ usd: s.get(a)! * px(a), factorBps: reserve(a).factorBps }));
  const debtUsd = (px: Px, dm = debt) => [...dm].reduce((s, [a, x]) => s + x * px(a), 0);
  const hf = (px: Px = oraclePx, s = supplied, dm = debt, c = collateral) => healthFactor(legs(px, s, c), debtUsd(px, dm));

  /** Shapes the protocol cannot express, so project() would give them a wrong meaning. */
  const malformed = (a: LendingAction) =>
    a.amount === "max" && a.type !== "withdraw" && a.type !== "repay" ? `"max" is accepted only for withdraw and repay`
    : a.type === "collateral" && typeof a.enabled !== "boolean" ? "collateral needs enabled: true or false"
    : undefined;

  /** State after the action, for both the venue's own checks and the mandate's projections. */
  function project(a: LendingAction) {
    const s = new Map(supplied), dm = new Map(debt), c = new Set(collateral);
    const have = (m: Map<string, number>) => m.get(a.asset) ?? 0;
    let amount = a.type === "collateral" ? 0 : a.amount === "max" ? (a.type === "withdraw" ? have(supplied) : have(debt)) : Number(a.amount);
    if (a.type === "repay") amount = Math.min(amount, have(debt));
    if (a.type === "supply") {
      s.set(a.asset, have(s) + amount);
      if (d.version === "aave-v3" && !collateral.has(a.asset) && !have(supplied) && reserve(a.asset).ltvBps > 0) c.add(a.asset);
    } else if (a.type === "withdraw") s.set(a.asset, have(s) - amount);
    else if (a.type === "borrow") dm.set(a.asset, have(dm) + amount);
    else if (a.type === "repay") dm.set(a.asset, have(dm) - amount);
    else if (a.enabled) c.add(a.asset);
    else c.delete(a.asset);
    return { s, dm, c, amount };
  }

  function check(a: LendingAction): string | undefined {
    const bad = malformed(a);
    if (bad) return bad;
    const r = reserve(a.asset);
    const { s, dm, c, amount } = project(a);
    if (a.type !== "collateral" && !(amount > 0)) return `nothing to ${a.type}`;
    const px = d.market.price(a.asset);
    if (a.type === "supply" || a.type === "repay") {
      if (isStable(a.asset) && amount > d.ledger.cash + 1e-9) return `insufficient cash: need ${usd(amount * px)}`;
      if (!isStable(a.asset) && amount > d.ledger.balance(a.asset) + 1e-12) return `insufficient ${a.asset} in the wallet: have ${dec(d.ledger.balance(a.asset))}`;
    }
    if (a.type === "withdraw" && (s.get(a.asset) ?? 0) < -1e-12) return `withdraw exceeds the ${a.asset} supplied`;
    if (a.type === "borrow" && !r.borrowable) return `${a.asset} is not borrowable`;
    if (a.type === "collateral" && a.enabled && (r.factorBps === 0 || !(supplied.get(a.asset)! > 0))) return `${a.asset} cannot be enabled as collateral`;
    if (a.type === "borrow" || a.type === "withdraw" || (a.type === "collateral" && !a.enabled)) {
      if (hf(oraclePx, s, dm, c) < 1) return "health factor would fall below 1";
      if (d.version === "aave-v3" && a.type === "borrow") {
        const cap = [...c].reduce((x, k) => x + (s.get(k) ?? 0) * oraclePx(k) * (reserve(k).ltvBps / 10_000), 0);
        if (debtUsd(oraclePx, dm) > cap) return "borrow exceeds the loan-to-value limit";
      }
    }
    return undefined;
  }

  function apply(a: LendingAction): Fill {
    const { s, dm, c, amount } = project(a);
    const px = d.market.price(a.asset);
    const value = amount * px;
    // USDC moves as cash units; volatile tokens move through the shared wallet.
    const stable = isStable(a.asset);
    if (a.type === "supply" || a.type === "repay") {
      if (stable) d.ledger.cash -= amount;
      else d.ledger.takeToken(a.asset, amount);
    }
    if (a.type === "withdraw" || a.type === "borrow") {
      if (stable) d.ledger.cash += amount;
      else d.ledger.addToken(a.asset, amount, value);
    }
    for (const [m, src] of [[supplied, s], [debt, dm]] as const) {
      m.clear();
      for (const [k, v] of src) if (v > 1e-12) m.set(k, v);
    }
    collateral.clear();
    for (const k of c) collateral.add(k);
    if (a.type !== "collateral") d.ledger.fill(value);
    return { px, size: amount, usd: value, fee: 0 };
  }

  /** Liquidates the largest debt against the largest collateral at the given protocol prices. */
  function liquidate(px: Px, h: number): VenueFill | undefined {
    const coll = legs(px).length ? [...collateral].filter((a) => (supplied.get(a) ?? 0) > 0).sort((x, y) => supplied.get(y)! * px(y) - supplied.get(x)! * px(x))[0] : undefined;
    const debtAsset = [...debt].sort(([x, a], [y, b]) => b * px(y) - a * px(x))[0]?.[0];
    if (!coll || !debtAsset) return undefined;
    const r = reserve(coll);
    const collUsd = supplied.get(coll)! * px(coll);
    const assetDebtUsd = debt.get(debtAsset)! * px(debtAsset);
    let repayUsd: number, lb: number;
    if (d.version === "aave-v3") {
      lb = r.bonusBps;
      const full = collUsd < V3_FULL_CLOSE_BELOW_USD || assetDebtUsd < V3_FULL_CLOSE_BELOW_USD;
      repayUsd = assetDebtUsd * (full ? 1 : v3CloseFactor(h));
    } else {
      lb = v4LiquidationBonusBps(h, r.bonusBps, V4_HF_MAX_BONUS, V4_BONUS_FACTOR);
      repayUsd = Math.min(assetDebtUsd, v4DebtToTarget(debtUsd(px), h, V4_TARGET_HF, lb, r.factorBps));
      if (assetDebtUsd - repayUsd < V4_DUST_USD) repayUsd = assetDebtUsd;
    }
    let seizeUsd = (repayUsd * lb) / 10_000;
    if (seizeUsd > collUsd) {
      seizeUsd = collUsd;
      repayUsd = seizeUsd / (lb / 10_000);
    }
    supplied.set(coll, supplied.get(coll)! - seizeUsd / px(coll));
    debt.set(debtAsset, debt.get(debtAsset)! - repayUsd / px(debtAsset));
    for (const m of [supplied, debt]) for (const [k, v] of m) if (v <= 1e-12) m.delete(k);
    // Collateral exhausted: the remaining debt becomes protocol deficit (v3.3+), not the account's.
    if (![...collateral].some((a) => (supplied.get(a) ?? 0) > 0)) debt.clear();
    d.ledger.closed.push(repayUsd - seizeUsd);
    return { action: { venue: id, type: "repay", asset: debtAsset, amount: dec(repayUsd / px(debtAsset)), rationale: `liquidated at HF ${h.toFixed(3)}: ${dec(seizeUsd / px(coll))} ${coll} seized` }, px: px(debtAsset), size: repayUsd / px(debtAsset), usd: repayUsd };
  }

  const adapter: VenueAdapter<LendingAction> = {
    id,
    kind: "lending",
    label: `Aave ${d.version === "aave-v3" ? "v3" : "v4"} (${env})`,
    env,
    types: ["supply", "withdraw", "borrow", "repay", "collateral"],
    async policy(a, ctx) {
      const m = limits(ctx);
      if (!m) return no(`${id} is not in the mandate`);
      // The sim account has no address, so any onBehalfOf is foreign.
      if (!pinned(a.onBehalfOf, undefined)) return no(`onBehalfOf ${a.onBehalfOf} is not the agent account; positions and debt never leave the account`);
      const list = a.type === "borrow" || a.type === "repay" ? m.borrow : m.supply;
      if (!list.includes(a.asset)) return no(`${a.type} ${a.asset} is not allowed`, `allowed: ${list.join(", ")}`);
      // Same shape rules and per-action cap as the live adapter (venues/aave-abi.ts), repay and withdraw included.
      const bad = malformed(a);
      if (bad) return no(bad);
      if (a.type === "collateral") return ok(`${a.type} ${a.asset} in scope`);
      const value = project(a).amount * d.market.price(a.asset);
      if (value > m.max_trade_usd) return no(`${usd(value)} is above the ${usd(m.max_trade_usd)} per-action cap`, `amount up to ${dec(m.max_trade_usd / d.market.price(a.asset))}`);
      if (a.type === "borrow" && debtUsd((k) => d.market.price(k)) + value > m.max_borrow_usd) return no(`total borrow would pass the ${usd(m.max_borrow_usd)} cap`);
      return ok(`${a.type} ${a.asset} in scope`);
    },
    async risk(a, ctx) {
      const m = limits(ctx)!;
      for (const k of new Set([a.asset, ...supplied.keys(), ...debt.keys()])) if (d.market.lendingOracle(k).stale) throw new Error(`${k} oracle is stale`);
      const { s, dm, c, amount } = project(a);
      const value = amount * d.market.price(a.asset);
      const changesHf = a.type === "borrow" || a.type === "withdraw" || (a.type === "collateral" && !a.enabled);
      if (changesHf && !adapter.riskReducing(a)) {
        const post = hf(oraclePx, s, dm, c);
        if (post < m.min_health_factor) {
          const room = maxAdditionalBorrowUsd(legs(oraclePx), debtUsd(oraclePx), m.min_health_factor);
          return no(`health factor would be ${post.toFixed(2)}, floor ${m.min_health_factor}`, a.type === "borrow" ? `borrow up to ${dec(room / oraclePx(a.asset))} ${a.asset}` : undefined);
        }
        return { ...ok(`health factor after ${Number.isFinite(post) ? post.toFixed(2) : "no debt"}`), usdNotional: value };
      }
      return { ...ok(`${a.type} ${usd(value)}`), usdNotional: a.type === "collateral" ? 0 : value };
    },
    async build(a) {
      const { amount } = project(a);
      return { venue: id, action: a, usdNotional: amount * d.market.price(a.asset), summary: `${a.type} ${dec(amount)} ${a.asset}`, payload: a };
    },
    async simulate(b) {
      const err = check(b.payload as LendingAction);
      return err ? { pass: false, detail: err } : { pass: true, detail: "protocol checks pass" };
    },
    async submit(b) {
      const err = check(b.payload as LendingAction);
      if (err) throw new Error(err);
      lastFill = apply(b.payload as LendingAction);
      return { ref: `sim-${id}-${b.action.type}` };
    },
    async reconcile() {
      const f = lastFill;
      lastFill = undefined;
      return f ? { pass: true, detail: `${dec(f.size)} at ${f.px.toFixed(4)}, HF ${hf().toFixed(3)}`, fill: { ...f } } : { pass: true, detail: "applied" };
    },
    async snapshot() {
      return snapshotOf({ id, kind: "lending", label: adapter.label, env }, venue, { healthFactor: hf() });
    },
    riskReducing: (a) => a.type === "repay" || (a.type === "withdraw" && debt.size === 0),
  };

  const venue: SimLending = {
    adapter,
    direct(a) {
      try {
        const err = check(a);
        return err ? { ok: false, detail: err } : { ok: true, detail: "applied", fill: apply(a) };
      } catch (e) {
        return { ok: false, detail: (e as Error).message };
      }
    },
    intrabar(bar: Bar) {
      if (!debt.size) return [];
      // Protocol prices at both bar extremes; the worse one decides.
      const at = (x: number): Px => (a) => (baseOf(a) === d.market.market ? d.market.lendingOracle(a, x).px : oraclePx(a));
      const lo = at(bar.l), hi = at(bar.h);
      const hLo = hf(lo), hHi = hf(hi);
      const [px, h] = hLo <= hHi ? [lo, hLo] : [hi, hHi];
      if (h >= 1) return [];
      const f = liquidate(px, h);
      return f ? [f] : [];
    },
    accrue(dtMs) {
      const y = dtMs / YEAR_MS;
      for (const [a, x] of supplied) supplied.set(a, x * (1 + res[a].supplyApr * y));
      for (const [a, x] of debt) {
        const z = res[a].borrowApr * y;
        debt.set(a, x * (1 + z + (z * z) / 2 + (z * z * z) / 6));
      }
    },
    equity: () => [...supplied].reduce((s, [a, x]) => s + x * d.market.price(a), 0) - debtUsd((a) => d.market.price(a)),
    gross: () => [...supplied].filter(([a]) => !isStable(a)).reduce((s, [a, x]) => s + x * d.market.price(a), 0) + [...debt].filter(([a]) => !isStable(a)).reduce((s, [a, x]) => s + x * d.market.price(a), 0),
    positions: (): SimPosition[] => [
      ...[...supplied].map(([a, x]) => ({ market: a, venue: id, size: x, entryPx: d.market.price(a), usd: x * d.market.price(a) })),
      ...[...debt].map(([a, x]) => ({ market: a, venue: id, size: -x, entryPx: d.market.price(a), usd: -x * d.market.price(a) })),
    ],
    healthFactor: () => hf(),
  };
  return venue;
}
