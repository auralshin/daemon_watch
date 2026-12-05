// Lending kit: a full VenueAdapter from a connector that reports facts (assets, account, oracle prices) and moves
// payloads. Same standard checks as the built-in Aave adapters: allow-lists, pinned onBehalfOf, HF floor on the
// post-trade projection, per-action and total-borrow caps, fail closed on missing data; repay and debt-free withdraw stay open.
import type { ActorContext, Built, LendingAction, Position, Reconciled, SimOutcome, Submitted, VenueAdapter } from "../../core/types.ts";
import type { LendingLimits } from "../../core/mandate.ts";
import { healthFactor, maxAdditionalBorrowUsd, maxWithdrawUsd, type CollateralLeg } from "../../core/lending-math.ts";
import type { VenueContext } from "../types.ts";
import { amountOf, decimalsOf, limitsOf, need, no, ok, pinned, safeSnapshot, usdText } from "./common.ts";

export type LendingAsset = {
  symbol: string;
  decimals: number;
  /** Liquidation threshold (or collateral factor) in bps; 0 when the asset cannot back debt. */
  collateralFactorBps: number;
  borrowable: boolean;
  /** Paused stops every action; frozen stops new exposure (supply, borrow, collateral on). */
  paused?: boolean;
  frozen?: boolean;
  address?: string;
};
export type LendingAccount = {
  /** Supplied balances in USD from the protocol; enabled false when supplied but not backing debt. */
  collateral: { asset: string; usd: number; enabled?: boolean }[];
  debt: { asset: string; usd: number }[];
  /** The protocol's own health factor, preferred over the kit's estimate when present. */
  healthFactor?: number;
};
export type LendingSim = SimOutcome & { healthFactorAfter?: number; debtUsdAfter?: number };
export type LendingConnector<P = unknown> = {
  assets(): Promise<LendingAsset[]>;
  account(): Promise<LendingAccount>;
  /** USD price from the protocol's own oracle. */
  price(asset: string): Promise<number>;
  build(a: LendingAction, ctx: ActorContext): Promise<P>;
  simulate(payload: P, ctx: ActorContext): Promise<LendingSim>;
  submit(payload: P, ctx: ActorContext): Promise<Submitted>;
  reconcile(sub: Submitted, payload: P, ctx: ActorContext): Promise<Reconciled>;
};

const hfText = (hf: number) => (Number.isFinite(hf) ? hf.toFixed(4) : "no debt");
const HF_HAIRCUT = 1e-4; // a suggested amount stays inside the HF limit despite rounding
const unitsText = (x: number, decimals: number) => {
  const d = Math.min(decimals, 6);
  return (Math.floor(x * 10 ** d) / 10 ** d).toFixed(d).replace(/\.?0+$/, "");
};
const sum = (rows: { usd: number }[]) => rows.reduce((s, r) => s + r.usd, 0);

export function lendingVenue<P>(ctx: VenueContext, c: LendingConnector<P>): VenueAdapter<LendingAction> {
  const readAccount = async () => {
    const acct = await c.account();
    for (const r of [...acct.collateral, ...acct.debt]) amountOf(r.usd, `${r.asset} balance`);
    if (acct.healthFactor !== undefined && !(acct.healthFactor > 0)) throw new Error("health factor is unavailable");
    return acct;
  };
  // Read fresh every time: a remembered "no debt" goes stale once a borrow fills. A failed read counts as debt.
  const debtFree = () => readAccount().then((acct) => acct.debt.every((d) => d.usd <= 0), () => false);
  const factorOf = (assets: LendingAsset[], symbol: string) => amountOf(assets.find((x) => x.symbol === symbol)?.collateralFactorBps, `${symbol} collateral factor`);
  /** Weighted collateral as one leg, matched to the protocol's own HF whenever it reports one. */
  const legsOf = (acct: LendingAccount, assets: LendingAsset[], debtUsd: number): CollateralLeg[] => {
    const est = acct.collateral.filter((x) => x.enabled !== false).reduce((s, x) => s + (x.usd * factorOf(assets, x.asset)) / 10_000, 0);
    const hf = acct.healthFactor;
    return [{ usd: hf !== undefined && Number.isFinite(hf) && debtUsd > 0 ? hf * debtUsd : est, factorBps: 10_000 }];
  };
  const limits = (actx: ActorContext) => limitsOf<LendingLimits>(actx, ctx.id);

  return {
    id: ctx.id,
    kind: "lending",
    label: ctx.label,
    env: ctx.env,
    types: ["supply", "withdraw", "borrow", "repay", "collateral"],

    async policy(a, actx) {
      const lim = limits(actx);
      if (!lim) return no(`${ctx.id} is not in the mandate`);
      if (!pinned(a.onBehalfOf, ctx.account)) return no(`onBehalfOf ${a.onBehalfOf} is not the agent account; positions and debt never leave the account`);
      if (a.amount === "max" && a.type !== "withdraw" && a.type !== "repay") return no(`"max" is accepted only for withdraw and repay`);
      if (a.type === "collateral" && typeof a.enabled !== "boolean") return no("collateral needs enabled: true or false");
      if (a.type !== "collateral" && a.amount !== "max" && !/[1-9]/.test(a.amount)) return no("amount must be above zero");
      const list = a.type === "borrow" || a.type === "repay" ? lim.borrow : lim.supply;
      if (!list.includes(a.asset)) return no(`${a.asset} is not allowed for ${a.type} on ${ctx.id}; mandate allows ${list.join(", ") || "none"}`);
      return ok(`${a.type} ${a.asset} is in the mandate; funds and debt stay with the account`);
    },

    async risk(a, actx) {
      const lim = limits(actx);
      if (!lim) return no(`${ctx.id} is not in the mandate`);
      const [assets, acct, rawPx] = await Promise.all([c.assets(), readAccount(), c.price(a.asset)]);
      const asset = assets.find((x) => x.symbol === a.asset);
      if (!asset) return no(`${a.asset} is not listed on ${ctx.label}`);
      const px = need(rawPx, `${a.asset} price`);
      const entering = a.type === "supply" || a.type === "borrow" || (a.type === "collateral" && a.enabled === true);
      if (asset.paused) return no(`${a.asset} is paused on ${ctx.label}`);
      if (entering && asset.frozen) return no(`${a.asset} is frozen on ${ctx.label}`);
      if (a.type === "borrow" && !asset.borrowable) return no(`${a.asset} is not borrowable on ${ctx.label}`);

      const debtUsd = sum(acct.debt);
      const legs = legsOf(acct, assets, debtUsd);
      const hfNow = healthFactor(legs, debtUsd);
      const floor = lim.min_health_factor;
      const supplied = acct.collateral.find((x) => x.asset === a.asset);
      const suppliedUsd = supplied?.usd ?? 0;
      const isCollateral = !!supplied && supplied.enabled !== false;
      const assetDebtUsd = acct.debt.find((x) => x.asset === a.asset)?.usd ?? 0;

      if (a.type === "collateral") {
        if (a.enabled && asset.collateralFactorBps <= 0) return no(`${a.asset} cannot back debt on ${ctx.label}`);
        if (a.enabled === isCollateral) return { ...ok(`${a.asset} collateral is already ${a.enabled ? "on" : "off"}`), usdNotional: 0 };
        if (suppliedUsd <= 0) return no(`nothing supplied in ${a.asset}`);
        const post = healthFactor([...legs, { usd: (a.enabled ? 1 : -1) * suppliedUsd, factorBps: asset.collateralFactorBps }], debtUsd);
        if (!a.enabled && post < floor) return no(`turning ${a.asset} collateral off would leave HF ${hfText(post)}, below the floor ${floor}; repay first`);
        return { ...ok(`${a.enabled ? "enable" : "disable"} ${a.asset} collateral: HF ${hfText(hfNow)} -> ${hfText(post)} (floor ${floor})`), usdNotional: 0 };
      }

      if (a.amount !== "max" && decimalsOf(a.amount) > asset.decimals) return no(`${a.asset} has ${asset.decimals} decimals; ${a.amount} has more`);
      if (a.type === "withdraw" && suppliedUsd <= 0) return no(`nothing supplied in ${a.asset}`);
      if (a.type === "repay" && assetDebtUsd <= 0) return no(`no ${a.asset} debt to repay`);
      let usd = a.amount === "max" ? (a.type === "withdraw" ? suppliedUsd : assetDebtUsd) : Number(a.amount) * px;
      if (a.type === "repay") usd = Math.min(usd, assetDebtUsd);

      const caps: [string, number][] = [[`max_trade_usd ${usdText(lim.max_trade_usd)}`, lim.max_trade_usd]];
      let post = hfNow;
      if (a.type === "supply") {
        post = healthFactor([...legs, { usd, factorBps: isCollateral ? asset.collateralFactorBps : 0 }], debtUsd);
      } else if (a.type === "withdraw") {
        const factor = isCollateral ? asset.collateralFactorBps : 0;
        caps.push(["supplied balance", suppliedUsd], [`HF floor ${floor}`, maxWithdrawUsd(legs, debtUsd, floor, factor) * (1 - HF_HAIRCUT)]);
        post = healthFactor([...legs, { usd: -usd, factorBps: factor }], debtUsd);
      } else if (a.type === "borrow") {
        caps.push([`HF floor ${floor}`, maxAdditionalBorrowUsd(legs, debtUsd, floor) * (1 - HF_HAIRCUT)], [`max_borrow_usd ${usdText(lim.max_borrow_usd)} (debt now ${usdText(debtUsd)})`, lim.max_borrow_usd - debtUsd]);
        post = healthFactor(legs, debtUsd + usd);
      } else {
        post = healthFactor(legs, Math.max(0, debtUsd - usd));
      }
      const [name, room] = caps.reduce((m, x) => (x[1] < m[1] ? x : m));
      if (usd > room) {
        const nearest = room > 0 && Number.isFinite(room) ? unitsText(room / px, asset.decimals) : "";
        return no(`${a.type} ${usdText(usd)} of ${a.asset} is over the ${name}: at most ${usdText(Math.max(0, room))}`, nearest && Number(nearest) > 0 ? `amount ${nearest}` : undefined);
      }
      return { ...ok(`${a.type} ${usdText(usd)} of ${a.asset}: HF ${hfText(hfNow)} -> ${hfText(post)} (floor ${floor})`), usdNotional: usd };
    },

    async build(a, actx): Promise<Built> {
      const payload = await c.build(a, actx);
      const px = a.type === "collateral" || a.amount === "max" ? 0 : await c.price(a.asset).catch(() => 0);
      const shown = a.type === "collateral" ? `${a.enabled ? "enable" : "disable"} collateral` : `${a.type} ${a.amount}`;
      return { venue: ctx.id, action: a, usdNotional: px > 0 ? Number(a.amount) * px : 0, summary: `${shown} ${a.asset} on ${ctx.label}`, payload };
    },

    async simulate(b, actx) {
      const a = b.action as LendingAction;
      const lim = limits(actx);
      if (!lim) return { pass: false, detail: `${ctx.id} is not in the mandate` };
      const r = await c.simulate(b.payload as P, actx);
      if (!r.pass) return r;
      const risky = a.type === "borrow" || a.type === "withdraw" || (a.type === "collateral" && !a.enabled);
      if (risky && r.healthFactorAfter !== undefined && !(r.healthFactorAfter >= lim.min_health_factor))
        return { pass: false, detail: `simulated HF ${hfText(r.healthFactorAfter)} is below the floor ${lim.min_health_factor}` };
      if (a.type === "borrow" && r.debtUsdAfter !== undefined && !(r.debtUsdAfter <= lim.max_borrow_usd))
        return { pass: false, detail: `simulated debt ${usdText(r.debtUsdAfter)} is over max_borrow_usd ${usdText(lim.max_borrow_usd)}` };
      return r;
    },

    submit: (b, actx) => c.submit(b.payload as P, actx),
    reconcile: (s, b, actx) => c.reconcile(s, b.payload as P, actx),

    snapshot: () =>
      safeSnapshot(ctx, async () => {
        const acct = await readAccount();
        const debtUsd = sum(acct.debt);
        const positions: Position[] = [
          ...acct.collateral.filter((x) => x.usd > 0).map((x) => ({ venue: ctx.id, kind: "lending" as const, label: `${x.asset} supplied`, asset: x.asset, usd: x.usd, detail: { collateral: x.enabled !== false } })),
          ...acct.debt.filter((x) => x.usd > 0).map((x) => ({ venue: ctx.id, kind: "lending" as const, label: `${x.asset} debt`, asset: x.asset, usd: -x.usd, detail: {} })),
        ];
        const hf = acct.healthFactor ?? healthFactor(debtUsd > 0 ? legsOf(acct, await c.assets(), debtUsd) : [], debtUsd);
        return { positions, healthFactor: hf, equityUsd: sum(positions) };
      }),

    riskReducing: (a) => a.type === "repay" || (a.type === "withdraw" && debtFree()),
  };
}
