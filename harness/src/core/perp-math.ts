// Hyperliquid margin and rounding rules shared by the live/paper adapter and the simulator.
// Source: hyperliquid docs (trading/liquidations, tick-and-lot-size). Owner: hyperliquid track may refine.

/** Maintenance margin is half the initial margin at max leverage, so maintenance leverage = 2 × max. */
export function maintenanceLeverage(maxLeverage: number): number {
  return 2 * maxLeverage;
}

/**
 * liq = price − side × marginAvailable / size / (1 − l × side), l = 1 / maintenance leverage.
 * side = +1 long, −1 short; size is absolute base units; marginAvailable = equity − maintenance margin.
 */
export function liquidationPrice(p: { markPx: number; side: 1 | -1; size: number; marginAvailable: number; maxLeverage: number }): number {
  const l = 1 / maintenanceLeverage(p.maxLeverage);
  if (p.size <= 0) return Number.NaN;
  return p.markPx - (p.side * p.marginAvailable) / p.size / (1 - l * p.side);
}

/** Percent move from mark to liquidation (Infinity when unreachable). With `side`, 0 once liq is at or past mark. */
export function liquidationDistancePct(markPx: number, liqPx: number, side?: 1 | -1): number {
  if (side !== undefined && side * (markPx - liqPx) <= 0) return 0;
  if (!Number.isFinite(liqPx) || liqPx <= 0) return Number.POSITIVE_INFINITY;
  return (Math.abs(markPx - liqPx) / markPx) * 100;
}

// px * 10^d carries float noise (0.29 * 1e5 = 28999.999…), so snap to the nearest integer before floor/ceil.
function scaledInt(x: number, mode: "nearest" | "down" | "up"): number {
  const n = Math.round(x);
  if (Math.abs(x - n) <= 1e-9 * Math.max(1, Math.abs(x))) return n;
  return mode === "down" ? Math.floor(x) : mode === "up" ? Math.ceil(x) : n;
}

/** Wire form: no trailing zeros, no exponent (the venue hashes the exact string). */
function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** Perp prices: at most 5 significant figures and at most (6 − szDecimals) decimals; integers always allowed. */
export function roundPrice(px: number, szDecimals: number, mode: "nearest" | "down" | "up" = "nearest"): string {
  if (!(px > 0) || !Number.isFinite(px)) throw new Error("price must be positive");
  const maxDecimals = Math.max(0, 6 - szDecimals);
  const sigDecimals = Math.max(0, 5 - (Math.floor(Math.log10(px)) + 1));
  const decimals = Number.isInteger(px) ? 0 : Math.min(maxDecimals, sigDecimals);
  const f = 10 ** decimals;
  return trimZeros((scaledInt(px * f, mode) / f).toFixed(decimals));
}

/** Sizes are rounded down to szDecimals, never up. */
export function roundSize(sz: number, szDecimals: number): string {
  const f = 10 ** szDecimals;
  return trimZeros((scaledInt(sz * f, "down") / f).toFixed(szDecimals));
}
