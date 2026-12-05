// Chart indicators, pure. Each returns one value per input bar (null until enough bars exist).
// Rolling windows are summed fresh each step rather than add-one-drop-one, so long series do not drift.

export type Series = (number | null)[];

export function sma(values: readonly number[], n: number): Series {
  return values.map((_, i) => {
    if (i < n - 1) return null;
    let s = 0;
    for (let j = i - n + 1; j <= i; j++) s += values[j];
    return s / n;
  });
}

/** Exponential moving average seeded with the simple average of the first n values. */
export function ema(values: readonly number[], n: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let prev = 0;
  for (let i = 0; i < n; i++) prev += values[i];
  prev /= n;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) out[i] = prev = values[i] * k + prev * (1 - k);
  return out;
}

/** Bollinger bands: SMA ± k population standard deviations. */
export function bollinger(values: readonly number[], n = 20, k = 2): { mid: Series; upper: Series; lower: Series } {
  const mid = sma(values, n);
  const upper: Series = [];
  const lower: Series = [];
  values.forEach((_, i) => {
    const m = mid[i];
    if (m === null) {
      upper.push(null);
      lower.push(null);
      return;
    }
    let ss = 0;
    for (let j = i - n + 1; j <= i; j++) ss += (values[j] - m) ** 2;
    const sd = Math.sqrt(ss / n);
    upper.push(m + k * sd);
    lower.push(m - k * sd);
  });
  return { mid, upper, lower };
}

/** Wilder's RSI. All gains gives 100, all losses 0, a flat series 50. */
export function rsi(values: readonly number[], n = 14): Series {
  const out: Series = new Array(values.length).fill(null);
  if (values.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  const value = () => (gain === 0 && loss === 0 ? 50 : loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[n] = value();
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = value();
  }
  return out;
}

/** Volume-weighted average of the typical price, re-anchored at each UTC day. */
export function vwap(bars: readonly { t: number; h: number; l: number; c: number; v?: number }[]): Series {
  let day = Number.NaN;
  let pv = 0;
  let vol = 0;
  return bars.map((b) => {
    const d = Math.floor(b.t / 86_400_000);
    if (d !== day) {
      day = d;
      pv = 0;
      vol = 0;
    }
    const v = b.v ?? 0;
    pv += ((b.h + b.l + b.c) / 3) * v;
    vol += v;
    return vol > 0 ? pv / vol : null;
  });
}
