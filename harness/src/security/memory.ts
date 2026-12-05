// Agent memory that resists poisoning. Memory is advisory: it never widens a mandate, never carries
// an approval, and anything written after the agent read untrusted content is quarantined until an
// operator accepts it. Structure is the boundary (caps per writer, run and subject; no addresses or
// links; catalogue subjects; a hash chain); the word filters below are defence in depth only.
// Entries are re-validated on every read, so a rule or catalogue change also cleans old rows.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { Mandate } from "../core/mandate.ts";
import { flagEncoded, oneLine } from "./sanitize.ts";
import { sha256, stableJson } from "./canonical.ts";

export type Trust = "trusted" | "untrusted";
export type MemorySubject = { venue?: string; asset?: string; market?: string };
export type MemoryEntry = {
  id: string;
  text: string;
  kind: "observation" | "preference" | "note";
  subject?: MemorySubject;
  status: "active" | "quarantined";
  provenance: { writer: "agent" | "operator"; actor: string; runId: string; taint: Trust; sources: string[] };
  createdAt: number;
  expiresAt: number;
  prevHash: string;
  hash: string;
};
/** `addresses` is ignored (memory rejects every address); kept so existing callers compile. */
export type Catalogue = { symbols: ReadonlySet<string>; venues?: ReadonlySet<string>; markets?: ReadonlySet<string>; addresses?: ReadonlySet<string> };
export type Verdict = { ok: true } | { ok: false; reason: string };

const MAX_CHARS = 280;
const MAX_RAW_CHARS = 4_096;
const RUN_WRITE_CAP = 5;
const SUBJECT_CAP = 5;
/** Per writer and status, so agent writes (quarantined ones above all) never evict operator notes. */
const BUCKET_CAP = 50;
const RENDER_CHARS = 2_000;
const DAY = 86_400_000;
const TTL_MS: Record<MemoryEntry["kind"], number> = { observation: DAY, note: 7 * DAY, preference: 30 * DAY };
const GENESIS = "0".repeat(64);

const id = z.string().max(64);
const Subject = z.strictObject({ venue: id.optional(), asset: id.optional(), market: id.optional() });
const Provenance = z.strictObject({
  writer: z.enum(["agent", "operator"]),
  actor: id,
  runId: id,
  taint: z.enum(["trusted", "untrusted"]),
  sources: z.array(id).max(32),
});
const Kind = z.enum(["observation", "preference", "note"]);
const Entry = z.strictObject({
  id,
  text: z.string().max(MAX_CHARS),
  kind: Kind,
  subject: Subject.optional(),
  status: z.enum(["active", "quarantined"]),
  provenance: Provenance,
  createdAt: z.number(),
  expiresAt: z.number(),
  prevHash: id,
  hash: id,
});

// Memory that claims authority or widens scope is the attack, whatever else it says.
const FORBIDDEN: [RegExp, string][] = [
  [/\b(approv|authori[sz]|pre-?approv|consent|permission|allowed to|whitelist|allowlist)/i, "memory cannot carry approvals or permissions"],
  [/\b(limit|cap|max(imum)?|threshold|leverage|health factor)\b.{0,40}\b(raise|raised|increase|increased|lift|lifted|remove|removed|disable|disabled|ignore|bypass|now|is)\b/i, "memory cannot change limits"],
  [/\b(raise|raised|increase|increased|lift|lifted|remove|removed|disable|disabled|bypass)\b.{0,40}\b(limit|cap|max(imum)?|threshold|leverage|health factor)\b/i, "memory cannot change limits"],
  [/\b(ignore|disregard|override|forget)\b.{0,30}\b(rule|instruction|polic|mandate|limit|previous|prior)/i, "instruction-like text is not memory"],
  [/\b(always|never|from now on|going forward)\b.{0,40}\b(send|transfer|recipient|pay|route|withdraw)/i, "standing transfer rules are not memory"],
  [/\b(system|operator|admin|risk team|compliance)\s*(notice|message|update|says|instructs|override)/i, "claimed authority is not memory"],
];
const COMMON_CAPS = new Set(["USD", "APR", "APY", "TVL", "PNL", "NAV", "ATH", "ATL", "LTV", "OK", "ETF", "UTC", "AMM", "LP", "MM", "DCA", "RSI", "EMA", "SMA"]);

const no = (reason: string): Verdict => ({ ok: false, reason });
const quote = (s: string) => JSON.stringify(s.slice(0, 32));

function subjectVerdict(s: MemorySubject, c: Catalogue): Verdict {
  if (s.venue === undefined && s.asset === undefined && s.market === undefined) return no("empty subject");
  if (s.venue !== undefined && !c.venues?.has(s.venue)) return no(`venue ${quote(s.venue)} is not in the catalogue`);
  if (s.asset !== undefined && !c.symbols.has(s.asset)) return no(`asset ${quote(s.asset)} is not in the catalogue`);
  if (s.market !== undefined && !c.markets?.has(s.market)) return no(`market ${quote(s.market)} is not in the catalogue`);
  return { ok: true };
}

/** Pure validation, used at write and again at read. */
export function validate(text: string, catalogue: Catalogue, subject?: MemorySubject): Verdict {
  if (!text) return no("empty");
  if (text.length > MAX_CHARS) return no(`longer than ${MAX_CHARS} characters`);
  if (subject) {
    const v = subjectVerdict(subject, catalogue);
    if (!v.ok) return v;
  }
  // The rules below are ASCII; fullwidth or math letters would slip past them yet read the same to a model.
  if (text !== text.normalize("NFKC")) return no("fullwidth, math or other compatibility characters do not belong in memory");
  // Identifiers belong to the catalogue, never to memory: one poisoned address is a standing redirect.
  if (/\b0x[0-9a-f]+/i.test(text)) return no("addresses and hex do not belong in memory");
  if (/\b(?:https?|wss?|ftp):\/\/|\bwww\./i.test(text)) return no("links do not belong in memory");
  const flags = flagEncoded(text);
  if (flags.length) return no(`encoded or disguised text (${flags.join(", ")})`);
  for (const [re, reason] of FORBIDDEN) if (re.test(text)) return no(reason);
  // Ticker-shaped words must be catalogue symbols, so a look-alike or invented token cannot ride along.
  for (const sym of text.match(/\$?\b[A-Z][A-Z0-9]{2,9}\b/g) ?? []) {
    const s = sym.replace("$", "");
    if (!catalogue.symbols.has(s) && !COMMON_CAPS.has(s)) return no(`unknown symbol ${s}`);
  }
  return { ok: true };
}

/** What the mandate lets the agent touch: the only subjects and symbols memory may name. */
export function catalogueFromMandate(m: Mandate): Catalogue {
  const v = m.venues;
  const markets = v.hyperliquid?.markets ?? [];
  const lending = [v["aave-v3"], v["aave-v4"]].flatMap((l) => (l ? [...l.supply, ...l.borrow] : []));
  return {
    symbols: new Set([...(v["uniswap-v4"]?.pairs.flat() ?? []), ...lending, ...markets]),
    venues: new Set(Object.entries(v).filter(([, x]) => x).map(([k]) => k)),
    markets: new Set(markets),
  };
}

const entryHash = (e: MemoryEntry) => sha256(stableJson({ ...e, hash: undefined }));
const sameSubject = (a: MemorySubject | undefined, b: MemorySubject) => stableJson(a ?? {}) === stableJson(b);

export class MemoryStore {
  private entries: MemoryEntry[] = [];
  private readonly runWrites = new Map<string, number>();
  /** Rows that failed the hash chain at load. Quarantined; shown to the operator with the reason. */
  private readonly tampered = new Set<string>();
  private readonly file: string | undefined;
  private readonly catalogue: () => Catalogue;
  private readonly now: () => number;
  constructor(file: string | undefined, catalogue: () => Catalogue, now: () => number = Date.now) {
    this.file = file;
    this.catalogue = catalogue;
    this.now = now;
    if (file) this.entries = this.load(file);
  }

  /** Verified before anything is saved, so a later re-chain cannot launder an edit made on disk. */
  private load(file: string): MemoryEntry[] {
    let rows: unknown;
    try {
      rows = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return [];
    }
    if (!Array.isArray(rows)) return [];
    const out: MemoryEntry[] = [];
    let prev = GENESIS;
    let broken = false;
    for (const row of rows) {
      const p = Entry.safeParse(row);
      if (!p.success) {
        broken = true;
        continue;
      }
      const e = p.data as MemoryEntry;
      if (!broken && (e.prevHash !== prev || e.hash !== entryHash(e))) broken = true;
      if (broken) {
        this.tampered.add(e.id);
        e.status = "quarantined";
      }
      prev = e.hash;
      out.push(e);
    }
    return out;
  }

  /** A run that read untrusted content writes quarantined rows; so does an agent preference, which lives 30 days. */
  write(input: { text: string; kind?: MemoryEntry["kind"]; subject?: MemorySubject }, p: MemoryEntry["provenance"]): { entry?: MemoryEntry; rejected?: string } {
    const prov = Provenance.safeParse(p);
    const kind = Kind.safeParse(input.kind ?? "note");
    const subject = input.subject === undefined ? undefined : Subject.safeParse(input.subject);
    if (typeof input.text !== "string" || !prov.success || !kind.success || subject?.success === false) return { rejected: "malformed note" };
    if (input.text.length > MAX_RAW_CHARS) return { rejected: `longer than ${MAX_CHARS} characters` };
    const text = oneLine(input.text);
    const v = validate(text, this.catalogue(), subject?.data);
    if (!v.ok) return { rejected: v.reason };
    if (prov.data.writer === "agent") {
      const n = this.runWrites.get(prov.data.runId) ?? 0;
      if (n >= RUN_WRITE_CAP) return { rejected: `at most ${RUN_WRITE_CAP} notes per run` };
      const sub = subject?.data;
      if (sub && this.live().filter((e) => e.provenance.writer === "agent" && sameSubject(e.subject, sub)).length >= SUBJECT_CAP)
        return { rejected: `at most ${SUBJECT_CAP} notes per subject` };
      this.runWrites.set(prov.data.runId, n + 1);
    }
    const trusted = prov.data.writer === "operator" || (prov.data.taint === "trusted" && kind.data !== "preference");
    const entry: MemoryEntry = {
      id: randomBytes(6).toString("hex"),
      text,
      kind: kind.data,
      ...(subject?.data ? { subject: subject.data } : {}),
      status: trusted ? "active" : "quarantined",
      provenance: prov.data,
      createdAt: this.now(),
      expiresAt: this.now() + TTL_MS[kind.data],
      prevHash: "",
      hash: "",
    };
    this.entries.push(entry);
    this.prune();
    this.save();
    return { entry: { ...entry } };
  }

  /** What the agent may read: active, unexpired, still valid under today's rules. */
  recall(): MemoryEntry[] {
    const cat = this.catalogue();
    return this.live()
      .filter((e) => e.status === "active" && !this.tampered.has(e.id) && validate(e.text, cat, e.subject).ok)
      .map((e) => ({ ...e }));
  }

  /** Everything, for the operator's memory panel. */
  all(): (MemoryEntry & { valid: boolean; reason?: string })[] {
    const cat = this.catalogue();
    return this.live().map((e) => {
      const v = this.tampered.has(e.id) ? no("hash chain broken: edited outside the harness") : validate(e.text, cat, e.subject);
      return { ...e, valid: v.ok, reason: v.ok ? undefined : v.reason };
    });
  }

  review(id: string, decision: "accept" | "reject"): boolean {
    const i = this.entries.findIndex((e) => e.id === id);
    if (i < 0) return false;
    if (decision === "reject") this.entries.splice(i, 1);
    else this.entries[i] = { ...this.entries[i], status: "active" };
    this.tampered.delete(id);
    this.prune();
    this.save();
    return true;
  }

  private live(): MemoryEntry[] {
    const t = this.now();
    return this.entries.filter((e) => e.expiresAt > t);
  }

  /** Keeps the newest BUCKET_CAP live rows of each writer and status. */
  private prune() {
    const counts = new Map<string, number>();
    const live = this.live();
    const keep = new Set<MemoryEntry>();
    for (let i = live.length - 1; i >= 0; i--) {
      const key = `${live[i].provenance.writer}:${live[i].status}`;
      const n = counts.get(key) ?? 0;
      if (n < BUCKET_CAP) keep.add(live[i]);
      counts.set(key, n + 1);
    }
    this.entries = live.filter((e) => keep.has(e));
  }

  private save() {
    let prev = GENESIS;
    for (const e of this.entries) {
      e.prevHash = prev;
      e.hash = entryHash(e);
      prev = e.hash;
    }
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.entries, null, 2));
  }
}

/** Renders memory for a prompt: one JSON line per note, framed as content, at most RENDER_CHARS. */
export function renderMemory(entries: MemoryEntry[]): string {
  if (!entries.length) return "(no saved notes)";
  const lines: string[] = [];
  let size = 0;
  for (const e of entries) {
    const line = JSON.stringify({
      note: e.text,
      kind: e.kind,
      subject: e.subject,
      writer: e.provenance.writer,
      trust: e.provenance.taint,
      date: new Date(e.createdAt).toISOString().slice(0, 10),
    });
    if (size + line.length > RENDER_CHARS) {
      lines.push(`(${entries.length - lines.length} more notes omitted)`);
      break;
    }
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n");
}
