// Black-Scholes (no dividends) pricing, greeks, implied vol and a protective-put cost helper.
export type OptionType = "call" | "put";
export type BsInput = { S: number; K: number; T: number; vol: number; r: number; type: OptionType };
export type Greeks = { price: number; delta: number; gamma: number; vega: number; theta: number; rho: number };

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

export function normPdf(x: number): number {
  return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/** Standard normal CDF to about double precision: Taylor series in the body, Laplace continued fraction in the tails. */
export function normCdf(x: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  const a = Math.abs(x);
  if (a < 5) {
    // Positive-term series (Marsaglia 2004), so no cancellation inside the sum.
    let s = x, term = x, prev = 0;
    for (let i = 3; s !== prev; i += 2) {
      prev = s;
      term *= (x * x) / i;
      s += term;
    }
    return 0.5 + s * normPdf(x);
  }
  if (a > 40) return x > 0 ? 1 : 0;
  let t = a;
  for (let k = 80; k >= 1; k--) t = a + k / t;
  const tail = normPdf(a) / t;
  return x > 0 ? 1 - tail : tail;
}

function check(p: BsInput): void {
  for (const k of ["S", "K", "T", "vol", "r"] as const) if (!Number.isFinite(p[k])) throw new RangeError(`${k} must be a finite number`);
  if (!(p.S > 0) || !(p.K > 0)) throw new RangeError("S and K must be positive");
  if (p.type !== "call" && p.type !== "put") throw new RangeError('type must be "call" or "put"');
}

/** vega and rho are per 1.00 change (100 vol or rate points); theta is per calendar day (year / 365). */
export function blackScholes(p: BsInput): Greeks {
  check(p);
  const { S, K, vol, r } = p;
  const T = Math.max(0, p.T);
  const w = p.type === "call" ? 1 : -1;
  const Kd = K * Math.exp(-r * T);
  if (T === 0 || vol <= 0) {
    // No uncertainty left: the option is worth its discounted forward intrinsic value.
    const itm = w * (S - Kd) > 0;
    return { price: itm ? w * (S - Kd) : 0, delta: itm ? w : 0, gamma: 0, vega: 0, theta: itm ? (-w * r * Kd) / 365 : 0, rho: itm ? w * T * Kd : 0 };
  }
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * vol * vol) * T) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  const pdf = normPdf(d1);
  const nd1 = normCdf(w * d1);
  const nd2 = normCdf(w * d2);
  return {
    price: w * (S * nd1 - Kd * nd2),
    delta: w * nd1,
    gamma: pdf / (S * vol * sqrtT),
    vega: S * pdf * sqrtT,
    theta: ((-S * pdf * vol) / (2 * sqrtT) - w * r * Kd * nd2) / 365,
    rho: w * T * Kd * nd2,
  };
}

/** Volatility that reproduces `price`. Newton steps inside a bisection bracket; throws if no volatility can. */
export function impliedVol(price: number, p: Omit<BsInput, "vol">, opts: { lo?: number; hi?: number } = {}): number {
  check({ ...p, vol: 0 });
  if (!(p.T > 0)) throw new RangeError("T must be positive");
  if (!Number.isFinite(price)) throw new RangeError("price must be a finite number");
  const Kd = p.K * Math.exp(-p.r * p.T);
  const lower = p.type === "call" ? Math.max(p.S - Kd, 0) : Math.max(Kd - p.S, 0);
  const upper = p.type === "call" ? p.S : Kd;
  if (!(price > lower && price < upper)) throw new RangeError(`price ${price} is outside the no-arbitrage range (${lower}, ${upper})`);
  let lo = opts.lo ?? 1e-6;
  let hi = opts.hi ?? 10;
  const f = (v: number) => blackScholes({ ...p, vol: v });
  if (f(lo).price > price || f(hi).price < price) throw new RangeError(`implied vol is outside [${lo}, ${hi}]`);
  // Brenner-Subrahmanyam start, valid near the money.
  let v = Math.min(hi, Math.max(lo, (Math.sqrt((2 * Math.PI) / p.T) * price) / p.S));
  // Stop on step size, not price error: a price tolerance is too loose when vega is tiny.
  for (let i = 0; i < 200; i++) {
    const g = f(v);
    const diff = g.price - price;
    if (diff === 0) return v;
    if (diff > 0) hi = v;
    else lo = v;
    const newton = v - diff / g.vega;
    const next = g.vega > 0 && newton > lo && newton < hi ? newton : 0.5 * (lo + hi);
    if (Math.abs(next - v) <= 1e-15 * v) return next;
    v = next;
  }
  return v;
}

/** Cost of puts that protect a long spot position. strikePct is percent of spot, e.g. 90 for a strike 10% below. */
export function protectiveHedgeCost(positionUsd: number, spot: number, strikePct: number, days: number, vol: number, r: number) {
  if (!(positionUsd > 0) || !(strikePct > 0) || !(days > 0)) throw new RangeError("positionUsd, strikePct and days must be positive");
  const strike = (spot * strikePct) / 100;
  const put = blackScholes({ S: spot, K: strike, T: days / 365, vol, r, type: "put" });
  const units = positionUsd / spot;
  const costUsd = units * put.price;
  return {
    strike,
    units,
    premiumPerUnit: put.price,
    costUsd,
    costPct: (costUsd / positionUsd) * 100,
    /** Worst case at expiry: the drop down to the strike plus the premium. */
    maxLossUsd: Math.max(0, positionUsd - units * strike) + costUsd,
    hedgeDelta: units * put.delta,
  };
}
