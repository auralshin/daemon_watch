// Pure mandate-screen derivations: the three-way hash check, ENS record parsing, limit rows, approvals and memory lanes.
// ENS records and memory text are untrusted: they are parsed here and rendered only as text by the views.
import type { Approval, MandateView, MemoryRow, Portfolio, VenueId, VenueInfo } from "../../api/types.ts";
import { parseSigCheck } from "../../api/parse.ts";
import { blockOf, enforcedAt, kindOf, venueName } from "../../lib/venues.ts";
import { gateLabel } from "../../ui/gates.ts";

// ---------- Hash check ----------
export type Source = "file" | "chain" | "ens";
export type LegState = "match" | "mismatch" | "unknown";
export type SourceHash = { source: Source; hash: string | null; problem?: string };
export type Leg = { a: Source; b: Source; state: LegState; why?: string };
export type HashCheck = { sources: Record<Source, SourceHash>; legs: Leg[]; agree: number; verdict: "agree" | "conflict" | "incomplete" };

const HASH = /^0x[0-9a-fA-F]{64}$/;
const MALFORMED = "not a 32-byte hash";

/** A 32-byte hex hash, lowercased for comparison (hex is ASCII, so no locale or normalisation issue). */
export function parseHash(v: unknown): string | null {
  return typeof v === "string" && HASH.test(v) ? v.toLowerCase() : null;
}

function source(s: Source, raw: unknown, err?: string): SourceHash {
  if (err) return { source: s, hash: null, problem: err };
  if (raw === undefined || raw === null || raw === "") return { source: s, hash: null, problem: "not set" };
  const hash = parseHash(raw);
  return hash ? { source: s, hash } : { source: s, hash: null, problem: MALFORMED };
}

/** One fixed word for tight spaces; the full problem text is shown elsewhere. */
export const problemWord = (s: SourceHash): "malformed" | "not set" | "unreadable" | null =>
  s.hash ? null : s.problem === MALFORMED ? "malformed" : s.problem === "not set" ? "not set" : "unreadable";

/** Each leg is tri-state: two missing values never count as agreement, a malformed one counts as a conflict. */
export function hashCheck(i: { file?: unknown; chain?: unknown; chainError?: string; ens?: unknown; ensError?: string }): HashCheck {
  const sources = { file: source("file", i.file), chain: source("chain", i.chain, i.chainError), ens: source("ens", i.ens, i.ensError) };
  const leg = (a: Source, b: Source): Leg => {
    const x = sources[a];
    const y = sources[b];
    const bad = x.problem === MALFORMED ? a : y.problem === MALFORMED ? b : null;
    if (bad) return { a, b, state: "mismatch", why: `${bad} value is ${MALFORMED}` };
    if (!x.hash || !y.hash) return { a, b, state: "unknown", why: `${!x.hash ? a : b}: ${(!x.hash ? x : y).problem}` };
    return x.hash === y.hash ? { a, b, state: "match" } : { a, b, state: "mismatch", why: "hashes differ" };
  };
  const legs = [leg("file", "chain"), leg("chain", "ens"), leg("file", "ens")];
  const agree = legs.filter((l) => l.state === "match").length;
  return { sources, legs, agree, verdict: legs.some((l) => l.state === "mismatch") ? "conflict" : agree === legs.length ? "agree" : "incomplete" };
}

// ---------- Integrity table ----------
export const SOURCE_NAME: Record<Source, string> = { file: "Mandate file", chain: "On-chain registry", ens: "ENS record" };
export type Mark = "Match" | "Different" | "Not set" | "Unreadable" | "Not compared";
export type IntegrityRow = { source: Source; hash: string | null; mark: Mark; problem?: string };

/** One row per source. A hash reads Match only against another readable hash; a malformed value reads Different. */
export function integrityRows(c: HashCheck): IntegrityRow[] {
  return (["file", "chain", "ens"] as const).map((source) => {
    const s = c.sources[source];
    if (!s.hash) {
      const w = problemWord(s);
      return { source, hash: null, mark: w === "not set" ? "Not set" : w === "unreadable" ? "Unreadable" : "Different", problem: s.problem };
    }
    const others = Object.values(c.sources).filter((o) => o.source !== source && o.hash);
    return { source, hash: s.hash, mark: !others.length ? "Not compared" : others.some((o) => o.hash === s.hash) ? "Match" : "Different" };
  });
}

const MARK_PHRASE: Partial<Record<Mark, string>> = { Different: "is different", "Not set": "is not set", Unreadable: "is unreadable" };
/** "File, chain and ENS match", or the sources that keep it from being true. */
export function integritySummary(c: HashCheck): string {
  if (c.verdict === "agree") return "File, chain and ENS match";
  return integrityRows(c).flatMap((r) => (MARK_PHRASE[r.mark] ? [`${SOURCE_NAME[r.source]} ${MARK_PHRASE[r.mark]}`] : [])).join("; ");
}

// ---------- ENS records ----------
const KNOWN = ["harness.mandate.hash", "harness.status", "harness.policy.version", "harness.registry", "harness.account", "harness.limits", "agent-context", "agent-endpoint[mcp]"];
export type EnsRecord = { key: string; value: string; known: boolean };
export function ensRecords(records: Record<string, unknown> | undefined): EnsRecord[] {
  if (!records) return [];
  const rows = Object.entries(records).map(([key, v]) => ({ key, value: typeof v === "string" ? v : String(v ?? ""), known: KNOWN.includes(key) }));
  const rank = (k: string) => (KNOWN.includes(k) ? KNOWN.indexOf(k) : KNOWN.length);
  return rows.sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key, "en"));
}

/** harness.status is untrusted text: only the two words the harness writes are shown as a status. */
export const ensStatus = (v: string | undefined): "active" | "paused" | "unrecognised" | null =>
  !v ? null : v === "active" || v === "paused" ? v : "unrecognised";

/** Copy only printable ASCII, so a hidden instruction can never ride along on the clipboard. */
export const safeToCopy = (s: string): boolean => s.length > 0 && /^[\x20-\x7E]+$/.test(s);

export type AgentContext = { ok: true; fields: [string, string][]; mandateHash: string | null } | { ok: false; reason: string };
/** ENSIP-26 agent-context: a JSON object whose values are shown as text; anything else is reported, never evaluated. */
export function parseAgentContext(raw: string | undefined): AgentContext {
  if (!raw) return { ok: false, reason: "not set" };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, reason: "not a JSON object" };
  const fields = Object.entries(v as Record<string, unknown>).map(([k, x]): [string, string] => [k, typeof x === "string" ? x : JSON.stringify(x) ?? String(x)]);
  return { ok: true, fields, mandateHash: parseHash((v as Record<string, unknown>).mandate_hash) };
}

// ---------- Limits ----------
type Unit = "usd" | "x" | "count" | "pct" | "bps" | "hf" | "share";
/** meter: used against a cap. floor: a live value that must stay at or above the floor. cap: a static bound. unknown: no live reading. */
export type LimitRow =
  | { kind: "meter"; id: string; label: string; used: number; max: number; unit: Unit; enforcedAt: string[] }
  | { kind: "floor"; id: string; label: string; current: number | null; floor: number; unit: Unit; enforcedAt: string[] }
  | { kind: "cap"; id: string; label: string; value: number; unit: Unit; enforcedAt: string[] }
  | { kind: "unknown"; id: string; label: string; max: number; unit: Unit; enforcedAt: string[]; why: string };
export type LimitGroup = { id: VenueId | "portfolio"; title: string; scope: string[]; rows: LimitRow[] };

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const meter = (id: string, label: string, used: unknown, max: number, unit: Unit, enforcedAt: string[], why: string): LimitRow =>
  fin(used) ? { kind: "meter", id, label, used, max, unit, enforcedAt } : { kind: "unknown", id, label, max, unit, enforcedAt, why };

export function limitGroups(m: MandateView, pf: Portfolio | null, venues: readonly VenueInfo[]): LimitGroup[] {
  const snap = (v: VenueId) => pf?.venues.find((s) => s.venue === v);
  const p = m.portfolio;
  const groups: LimitGroup[] = [
    {
      id: "portfolio",
      title: "Portfolio",
      scope: [],
      rows: [
        meter("turnover", "Daily turnover", p.turnoverUsedUsd, p.max_daily_turnover_usd, "usd", ["gate 4"], "no reading"),
        meter("gross", "Gross exposure", p.grossExposureUsd, p.max_gross_exposure_usd, "usd", ["gate 4"], "no reading"),
        meter("drawdown", "24h drawdown (breaker)", p.drawdown24hPct, p.max_drawdown_24h_pct, "pct", ["gate 4 breaker"], "no reading"),
        meter("rate", "Actions in the last minute", p.actionsLastMinute, p.max_actions_per_minute, "count", ["gate 2"], "no reading"),
        { kind: "cap", id: "auto", label: "Human approval above", value: p.auto_approve_below_usd, unit: "usd", enforcedAt: ["gate 4 → approvals"] },
      ],
    },
  ];
  for (const id of Object.keys(m.venues)) {
    const kind = kindOf(venues, id);
    const title = venueName(venues, id);
    const s = snap(id);
    const live = !!s && !s.error;
    const at = (limit: string, kit: string[]) => enforcedAt(id, limit, kit);
    const spot = kind === "spot" ? blockOf(m, id, "spot") : undefined;
    const lend = kind === "lending" ? blockOf(m, id, "lending") : undefined;
    const perp = kind === "perp" ? blockOf(m, id, "perp") : undefined;
    if (spot)
      groups.push({
        id,
        title,
        scope: spot.limits.pairs.map((x) => x.join("/")),
        rows: [
          meter("trade", "Last trade vs per-trade cap", spot.used.tradeUsd, spot.limits.max_trade_usd, "usd", at("trade", ["gate 4"]), "no trade in 24h"),
          { kind: "cap", id: "slip", label: "Max slippage", value: spot.limits.max_slippage_bps, unit: "bps", enforcedAt: at("slip", ["gate 5 minOut"]) },
          { kind: "cap", id: "dev", label: "Max deviation vs oracle", value: spot.limits.max_price_deviation_vs_oracle_bps, unit: "bps", enforcedAt: at("dev", ["gate 4", "gate 5 minOut"]) },
        ],
      });
    else if (lend) {
      const hf = !live ? null : fin(s.healthFactor) && s.healthFactor <= 1e6 ? s.healthFactor : Infinity;
      groups.push({
        id,
        title,
        scope: [...lend.limits.supply.map((a) => `supply ${a}`), ...lend.limits.borrow.map((a) => `borrow ${a}`)],
        rows: [
          meter("debt", "Debt vs max borrow", live ? lend.used.borrowUsd : undefined, lend.limits.max_borrow_usd, "usd", ["gate 4", "gate 6"], "venue not reporting"),
          meter("trade", "Last action vs per-action cap", lend.used.tradeUsd, lend.limits.max_trade_usd, "usd", ["gate 4"], "no action in 24h"),
          { kind: "floor", id: "hf", label: "Health factor", current: hf, floor: lend.limits.min_health_factor, unit: "hf", enforcedAt: at("hf", ["gate 4", "gate 6"]) },
        ],
      });
    } else if (perp) {
      const largest = live ? Math.max(0, ...s.positions.filter((x) => x.kind === "perp").map((x) => Math.abs(x.usd))) : undefined;
      const l = perp.limits;
      groups.push({
        id,
        title,
        scope: l.markets.map((x) => `${x}-PERP`),
        rows: [
          meter("lev", "Leverage", perp.used.leverage ?? (live ? 0 : undefined), l.max_leverage, "x", at("lev", ["gate 4"]), "venue not reporting"),
          meter("ntl", "Largest position notional", largest, l.max_notional_usd, "usd", ["gate 4"], "venue not reporting"),
          meter("orders", "Open orders", perp.used.openOrders, l.max_open_orders, "count", ["gate 4"], "no reading"),
          { kind: "floor", id: "liq", label: "Liquidation distance", current: live ? (s.liquidationDistancePct ?? Infinity) : null, floor: l.min_liquidation_distance_pct, unit: "pct", enforcedAt: ["gate 4"] },
          { kind: "cap", id: "band", label: "Price band vs oracle", value: l.price_band_bps, unit: "bps", enforcedAt: ["gate 4"] },
          { kind: "cap", id: "slip", label: "Max slippage", value: l.max_slippage_bps, unit: "bps", enforcedAt: ["gate 4"] },
          { kind: "cap", id: "depth", label: "Max share of visible book", value: l.max_book_depth_share, unit: "share", enforcedAt: ["gate 4"] },
        ],
      });
    } else {
      // A plugin's own limits schema: list its scalar fields as written; the gates still enforce them.
      const block = m.venues[id]?.limits ?? {};
      groups.push({ id, title, scope: Object.entries(block).filter(([, v]) => v === null || typeof v !== "object" || Array.isArray(v)).map(([k, v]) => `${k} ${String(v)}`), rows: [] });
    }
  }
  return groups;
}

/** Where a limit is enforced, with the check's name in place of its number: "gate 4" → "Risk". */
export const checkNames = (at: readonly string[]): string[] => at.map((e) => e.replace(/\bgate (\d)\b/g, (_, n: string) => gateLabel(Number(n))));

/** Floor state for a live value: unknown without a reading, breach below the floor, near within 25% above it. */
export function floorState(current: number | null, floor: number): "unknown" | "breach" | "near" | "ok" {
  if (current === null) return "unknown";
  if (current < floor) return "breach";
  return current < floor * 1.25 ? "near" : "ok";
}

// ---------- Operator controls ----------
/** A fork scenario's button label, by its effect: "Aave v3 ETH oracle -20%" → "Drop ETH oracle 20%". */
export function scenarioLabel(s: { id: string; title: string }): string {
  if (s.id === "restore") return "Restore oracle";
  const m = /\b([A-Z]{2,6}) oracle ([-+])(\d+(?:\.\d+)?)%/.exec(s.title);
  return m ? `${m[2] === "-" ? "Drop" : "Raise"} ${m[1]} oracle ${m[3]}%` : s.title;
}

// ---------- Approvals ----------
export const pendingApprovals = (list: readonly Approval[], now: number): Approval[] =>
  list.filter((a) => a.status === "pending" && a.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt);

// ---------- Memory ----------
export type MemoryLanes = { quarantined: MemoryRow[]; active: MemoryRow[] };
export function memoryLanes(rows: readonly MemoryRow[]): MemoryLanes {
  const newest = (a: MemoryRow, b: MemoryRow) => b.createdAt - a.createdAt;
  return { quarantined: rows.filter((r) => r.status === "quarantined").sort(newest), active: rows.filter((r) => r.status === "active").sort(newest) };
}
/** Never release a row that fails validation: accepting a tampered row clears its tamper flag on the server. */
export const canAccept = (r: MemoryRow): boolean => r.status === "quarantined" && r.valid;

// ---------- Signed mandate ----------
export type SignerView = { tone: "guard" | "warn" | "down" | "neutral"; word: string; signer?: string; chainId?: number; account?: string; reason?: string };
const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** mandate.sig.json as the server checked it. A signature is only trusted against a configured owner. */
export function signerView(raw: unknown, owner: unknown): SignerView {
  const sig = parseSigCheck(raw);
  if (!sig) return { tone: "neutral", word: "not reported" };
  // The server names the file; a reader only needs to know there is none.
  if (!sig.ok) return /^no mandate\.sig\.json\b/.test(sig.reason) ? { tone: "warn", word: "no signature file found" } : { tone: "warn", word: "not verified", reason: sig.reason };
  const at = { signer: sig.signer, chainId: sig.chainId, account: sig.account };
  if (typeof owner !== "string" || !ADDR.test(owner)) return { tone: "warn", word: "signed, but no owner is set to check it against", ...at };
  return owner.toLowerCase() === sig.signer.toLowerCase() ? { tone: "guard", word: "signed by the owner", ...at } : { tone: "down", word: "signed by someone other than the owner", ...at };
}
