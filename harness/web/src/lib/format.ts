// Display formatters. Pure, cached Intl instances, never created during render.
// Decimal strings (Hyperliquid prices, chain amounts) are formatted as strings so no digit is lost to a float.

const DASH = "—";
const nf = new Map<string, Intl.NumberFormat>();
function numberFormat(key: string, opts: Intl.NumberFormatOptions): Intl.NumberFormat {
  let f = nf.get(key);
  if (!f) nf.set(key, (f = new Intl.NumberFormat("en-US", opts)));
  return f;
}

const finite = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/** Fixed decimals with grouping: fmtNum(1234.5, 2) → "1,234.50". */
export function fmtNum(v: number | null | undefined, dp = 2): string {
  if (!finite(v)) return DASH;
  return numberFormat(`n${dp}`, { minimumFractionDigits: dp, maximumFractionDigits: dp }).format(v);
}

/** "$1,234.56"; compact: "$1.23M"; sign: "+$12.00" / "-$12.00". */
export function fmtUsd(v: number | null | undefined, o: { dp?: number; compact?: boolean; sign?: boolean } = {}): string {
  if (!finite(v)) return DASH;
  const abs = Math.abs(v);
  const body = o.compact && abs >= 10_000 ? fmtCompact(abs) : fmtNum(abs, o.dp ?? (abs !== 0 && abs < 1 ? 4 : 2));
  const sign = v < 0 ? "-" : o.sign && v > 0 ? "+" : "";
  return `${sign}$${body}`;
}

/** 1234567 → "1.23M". */
export function fmtCompact(v: number | null | undefined, dp = 2): string {
  if (!finite(v)) return DASH;
  return numberFormat(`c${dp}`, { notation: "compact", maximumFractionDigits: dp }).format(v);
}

/** Basis points in, "50 bp" out. */
export function fmtBps(bps: number | null | undefined, dp = 0): string {
  return finite(bps) ? `${fmtNum(bps, dp)} bp` : DASH;
}

/** Percent in (12.5 means 12.5%), "12.50%" out. */
export function fmtPct(pct: number | null | undefined, o: { dp?: number; sign?: boolean } = {}): string {
  if (!finite(pct)) return DASH;
  const s = fmtNum(pct, o.dp ?? 2);
  return `${o.sign && pct > 0 ? "+" : ""}${s}%`;
}

/** A ratio in (0.125), "12.50%" out. */
export const fmtRatio = (r: number | null | undefined, dp = 2): string => (finite(r) ? fmtPct(r * 100, { dp }) : DASH);

export type Dir = "up" | "down" | "flat";
/** Sign plus colour plus arrow, never colour alone (WCAG 1.4.1). */
export function pnl(v: number | null | undefined, format: (x: number) => string = (x) => fmtUsd(x, { sign: true })): { text: string; dir: Dir; arrow: string } {
  if (!finite(v)) return { text: DASH, dir: "flat", arrow: "" };
  const dir: Dir = v > 0 ? "up" : v < 0 ? "down" : "flat";
  return { text: format(v), dir, arrow: dir === "up" ? "▲" : dir === "down" ? "▼" : "" };
}

/** Health factor: no debt (null, Infinity, -1 or above 1e6) shows as ∞. */
export function fmtHf(hf: number | null | undefined): string {
  if (hf === null || hf === undefined || hf === Infinity || hf === -1 || (finite(hf) && hf > 1e6)) return "∞";
  return finite(hf) ? fmtNum(hf, 2) : DASH;
}

/** Groups and optionally rounds (half up) a decimal string without converting to a float. */
export function fmtDecimal(s: string | null | undefined, dp?: number): string {
  if (s === null || s === undefined) return DASH;
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) return DASH;
  let [, neg, int, frac = ""] = m;
  if (dp !== undefined) {
    if (frac.length > dp) {
      const roundUp = frac.charCodeAt(dp) >= 53; // "5"
      frac = frac.slice(0, dp);
      if (roundUp) {
        const digits = (int + frac).split("");
        let i = digits.length - 1;
        while (i >= 0 && digits[i] === "9") digits[i--] = "0";
        if (i < 0) digits.unshift("1");
        else digits[i] = String(Number(digits[i]) + 1);
        int = digits.slice(0, digits.length - dp).join("");
        frac = digits.slice(digits.length - dp).join("");
      }
    } else frac = frac.padEnd(dp, "0");
  }
  int = int.replace(/^0+(?=\d)/, "");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const zero = /^[0,]*$/.test(grouped) && /^0*$/.test(frac);
  return `${neg && !zero ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`;
}

/** Raw chain units (bigint or its string) to a grouped decimal string: fmtUnits("1500000", 6) → "1.5". */
export function fmtUnits(raw: bigint | string | null | undefined, decimals: number, dp?: number): string {
  if (raw === null || raw === undefined) return DASH;
  let v: bigint;
  try {
    v = typeof raw === "bigint" ? raw : BigInt(raw);
  } catch {
    return DASH;
  }
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  const s = `${neg ? "-" : ""}${abs / base}${frac ? `.${frac}` : ""}`;
  return fmtDecimal(s, dp);
}

/** Price with decimals chosen by magnitude, for numbers we computed ourselves. */
export function fmtPx(v: number | null | undefined): string {
  if (!finite(v)) return DASH;
  const a = Math.abs(v);
  return fmtNum(v, a >= 10_000 ? 1 : a >= 100 ? 2 : a >= 1 ? 4 : 6);
}

/** Dollar price with a fixed number of decimals, so a ticking value keeps its width: fmtUsdPx("1392.8", 2) → "$1,392.80". */
export function fmtUsdPx(v: number | string | null | undefined, dp: number): string {
  const s = typeof v === "string" ? fmtDecimal(v, dp) : fmtNum(v, dp);
  return s === DASH ? s : s.startsWith("-") ? `-$${s.slice(1)}` : `$${s}`;
}

// Cut, never rounded: these are limits and fills. Leading zeros do not count towards the six digits.
const cutFrac = (frac: string | undefined): string => (frac === undefined ? "" : `.${frac.length > 6 ? /^0*\d{1,6}/.exec(frac)![0] : frac}`);

/**
 * Tidies the numbers in a server sentence for display: decimals keep at most 6 significant decimals, and amounts
 * of 4+ digits get thousands separators. A whole number counts as an amount only after "$" or before a ticker
 * ("4600 USDC"), so hashes, ids, chain ids and years are left alone.
 */
export function tidyAmounts(text: string): string {
  return text.replace(/(?<![\w.,])(\$?)(\d+)(?:\.(\d+))?(?!\w|[.,]\d)/g, (m, usd: string, int: string, frac: string | undefined, at: number) => {
    const amount = usd !== "" || frac !== undefined || /^ [A-Z][A-Z0-9]{1,9}\b/.test(text.slice(at + m.length));
    return `${usd}${amount && int.length > 3 ? fmtDecimal(int) : int}${cutFrac(frac)}`;
  });
}

const NEAREST_WORDS: Record<string, string> = { amountIn: "You pay", amountUsd: "Add (USD)", lowerPx: "Lower price", upperPx: "Upper price", amount: "Amount", size: "Size" };
/** A check's "nearest allowed" text in the ticket's words: "amountIn 5000 USDC would pass" → "You pay 5,000 USDC would pass". Display only. */
export const nearestWords = (text: string): string =>
  tidyAmounts(text.replace(/\b(amountIn|amountUsd|lowerPx|upperPx|amount|size) (\d+)(?:\.(\d+))?/g, (_, k: string, int: string, frac?: string) => `${NEAREST_WORDS[k]} ${fmtDecimal(int)}${cutFrac(frac)}`));

/** Leverage multiple: "2.5×". */
export const fmtLev = (v: number | null | undefined, dp = 1): string => (finite(v) ? `${fmtNum(v, dp)}×` : DASH);

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const toMs = (t: number | string | Date): number => (t instanceof Date ? t.getTime() : typeof t === "string" ? Date.parse(t) : t);

/** "HH:MM:SS.mmm" in UTC. */
export function fmtTime(t: number | string | Date | null | undefined, ms = true): string {
  if (t === null || t === undefined) return DASH;
  const d = new Date(toMs(t));
  if (Number.isNaN(d.getTime())) return DASH;
  const base = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return ms ? `${base}.${pad(d.getUTCMilliseconds(), 3)}` : base;
}

/** "2026-11-29 14:03 UTC". */
export function fmtDateTime(t: number | string | Date | null | undefined): string {
  if (t === null || t === undefined) return DASH;
  const d = new Date(toMs(t));
  if (Number.isNaN(d.getTime())) return DASH;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** Elapsed milliseconds as "850ms", "4.2s", "3m 05s", "2h 10m", "3d". */
export function fmtAge(ms: number | null | undefined): string {
  if (!finite(ms) || ms < 0) return DASH;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${pad(Math.floor((ms % 60_000) / 1000))}s`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ${pad(Math.floor((ms % 3_600_000) / 60_000))}m`;
  return `${Math.floor(ms / 86_400_000)}d`;
}

/** Age of `t` at `now`; `now` ticks once a second, so it can trail a fresh event and is clamped at 0. */
export const fmtSince = (now: number, t: number): string => fmtAge(Math.max(0, now - t));

/** "0xabcd…1234" for addresses and hashes; other text is returned as is. */
export function fmtHash(h: string | null | undefined, head = 6, tail = 4): string {
  if (!h) return DASH;
  return h.length > head + tail + 1 ? `${h.slice(0, head)}…${h.slice(-tail)}` : h;
}

/** Splits a sentence around 0x values of 32 to 64 hex digits (order ids, addresses, transaction hashes) so each can be shortened. */
export const splitHashes = (text: string): (string | { hash: string })[] =>
  text.split(/\b(0x[0-9a-fA-F]{32,64})\b/).map((p, i) => (i % 2 ? { hash: p } : p)).filter((p) => p !== "");

/** Copy only printable ASCII, so a hidden instruction can never ride along on the clipboard. */
export const safeToCopy = (s: string): boolean => s.length > 0 && /^[\x20-\x7E]+$/.test(s);

export const isAddress =(s: unknown): s is `0x${string}` => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
export const isTxHash = (s: unknown): s is `0x${string}` => typeof s === "string" && /^0x[0-9a-fA-F]{64}$/.test(s);

/** Explorer link, built only from a validated address or tx hash and an http(s) base. */
export function explorerLink(base: string | null | undefined, value: string, kind: "address" | "tx"): string | undefined {
  if (!base || !/^https?:\/\/[\w.-]+(:\d+)?(\/[\w./-]*)?$/.test(base)) return undefined;
  if (kind === "address" ? !isAddress(value) : !isTxHash(value)) return undefined;
  return `${base.replace(/\/$/, "")}/${kind}/${value}`;
}

/** Truncates on grapheme boundaries so an emoji or accent is never cut in half. */
export function truncateGraphemes(s: string, max: number): { text: string; truncated: boolean } {
  if (s.length <= max) return { text: s, truncated: false };
  const seg = new Intl.Segmenter("en", { granularity: "grapheme" });
  let out = "";
  let n = 0;
  for (const { segment } of seg.segment(s)) {
    if (n++ >= max) return { text: `${out}…`, truncated: true };
    out += segment;
  }
  return { text: out, truncated: false };
}

/** Utilisation tone: under 70% guard, 70-90% warn, over 90% down. */
export function utilTone(used: number, max: number): "guard" | "warn" | "down" {
  const r = max > 0 ? used / max : 1;
  return r > 0.9 ? "down" : r >= 0.7 ? "warn" : "guard";
}
