// Health-factor maths shared by the Aave adapters (post-trade projections) and the simulator,
// so paper, sim and fork runs agree. Live decisions still read the protocol's own numbers first.

export type CollateralLeg = { usd: number; /** v3 liquidation threshold or v4 collateral factor, bps */ factorBps: number };

/** HF = Σ(value × factor) / debt. Infinity with no debt, matching the protocols' uint max. */
export function healthFactor(collateral: readonly CollateralLeg[], debtUsd: number): number {
  if (debtUsd <= 0) return Number.POSITIVE_INFINITY;
  return collateral.reduce((s, c) => s + (c.usd * c.factorBps) / 10_000, 0) / debtUsd;
}

/** Extra debt that keeps HF at or above `floor`. */
export function maxAdditionalBorrowUsd(collateral: readonly CollateralLeg[], debtUsd: number, floor: number): number {
  const capacity = collateral.reduce((s, c) => s + (c.usd * c.factorBps) / 10_000, 0) / floor;
  return Math.max(0, capacity - debtUsd);
}

/** USD of one collateral asset that can be withdrawn keeping HF at or above `floor`. Infinity when HF is unaffected. */
export function maxWithdrawUsd(collateral: readonly CollateralLeg[], debtUsd: number, floor: number, factorBps: number): number {
  if (debtUsd <= 0 || factorBps <= 0) return Number.POSITIVE_INFINITY;
  const weighted = collateral.reduce((s, c) => s + (c.usd * c.factorBps) / 10_000, 0);
  return Math.max(0, ((weighted - floor * debtUsd) * 10_000) / factorBps);
}

/** Price at which a single collateral asset brings HF to 1. */
export function liquidationPrice(collateralAmount: number, factorBps: number, debtUsd: number): number {
  return collateralAmount > 0 ? debtUsd / ((collateralAmount * factorBps) / 10_000) : Number.POSITIVE_INFINITY;
}

/** Aave v3: liquidators may close 50% of debt, or 100% at HF <= 0.95 (v3.6 source). */
export function v3CloseFactor(hf: number): number {
  return hf <= 0.95 ? 1 : 0.5;
}

/** Aave v4 Dutch-auction bonus (LiquidationLogic.sol v0.5.11). Returns the multiplier in bps, e.g. 10555. */
export function v4LiquidationBonusBps(hf: number, maxLbBps: number, hfForMaxBonus = 0.9, bonusFactorBps = 9000): number {
  if (hf <= hfForMaxBonus) return maxLbBps;
  const minLb = ((maxLbBps - 10_000) * bonusFactorBps) / 10_000 + 10_000;
  return minLb + ((maxLbBps - minLb) * Math.max(0, 1 - hf)) / (1 - hfForMaxBonus);
}

/** Aave v4: debt a liquidator repays to bring HF back to `target` (no close factor in v4). */
export function v4DebtToTarget(debtUsd: number, hf: number, target: number, lbBps: number, cfBps: number): number {
  if (hf >= 1) return 0;
  const denom = target - (lbBps / 10_000) * (cfBps / 10_000);
  return denom <= 0 ? debtUsd : Math.min(debtUsd, (debtUsd * (target - hf)) / denom);
}
