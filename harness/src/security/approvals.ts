// Human approvals live here, server-side. Text that claims an approval approves nothing.
// An approval is bound to the exact action's hash, so the action cannot be swapped after approval.
// The pipeline hashes the action with the mandate hash and version; the store adds chain and account.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { redactSecrets } from "./secrets.ts";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "used";
/** Fixed for a store's life, and part of every approval's hash. */
export type ApprovalBinding = { chainId?: number; account?: string; mandateHash?: string; policyVersion?: number };
export type Approval = {
  id: string;
  actionHash: string;
  action: unknown;
  binding: ApprovalBinding;
  summary: string;
  usdNotional: number;
  requestedBy: string;
  reason: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedBy?: string;
};

const TTL_MS = 10 * 60_000;
const MAX_ITEMS = 500;
const STATUSES: readonly string[] = ["pending", "approved", "rejected", "used"];
/** The only moves; a line read back that moves any other way (out of used or rejected) is ignored. */
const NEXT: Record<ApprovalStatus, readonly ApprovalStatus[]> = { pending: ["approved", "rejected"], approved: ["used"], rejected: [], used: [] };

/** Stable hash over the action, ignoring free-text rationale. */
export function actionHash(action: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).filter((k) => k !== "rationale").sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
      : v;
  return createHash("sha256").update(JSON.stringify(canonical(action))).digest("hex");
}

// Summaries can quote plugin text, so the file gets the same redaction as any other sink.
const toLine = (a: Approval) => `${redactSecrets(JSON.stringify(a))}\n`;

const chain = (a: Approval): Approval[] => {
  const pending: Approval = { ...a, status: "pending", decidedBy: undefined };
  if (a.status === "pending") return [pending];
  const decided: Approval = { ...a, status: a.status === "used" ? "approved" : a.status };
  return a.status === "used" ? [pending, decided, a] : [pending, decided];
};

function parseLine(line: string): Approval | undefined {
  try {
    const r = JSON.parse(line);
    return r && typeof r.id === "string" && typeof r.actionHash === "string" && STATUSES.includes(r.status) && Number.isFinite(r.createdAt) && Number.isFinite(r.expiresAt) ? r : undefined;
  } catch {
    return undefined;
  }
}

/**
 * With `file`, every change is appended to that JSONL before it takes effect, so pending, decided and
 * used approvals survive a restart. One live store per file: two processes sharing one do not see each other.
 */
export class ApprovalStore {
  private readonly items = new Map<string, Approval>();
  private readonly now: () => number;
  private readonly binding: ApprovalBinding;
  private readonly file?: string;
  constructor(now: () => number = Date.now, binding: ApprovalBinding = {}, file?: string) {
    this.now = now;
    this.binding = binding;
    this.file = file;
    if (file) this.load(file);
  }

  private load(file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const t = this.now();
    for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
      const r = parseLine(line);
      const prev = r && this.items.get(r.id);
      // The file is not trusted: an id starts pending, in the past, and lives at most the TTL.
      if (r && !prev && r.status === "pending" && r.createdAt <= t) this.items.set(r.id, { ...r, expiresAt: Math.min(r.expiresAt, r.createdAt + TTL_MS) });
      else if (r && prev && NEXT[prev.status].includes(r.status)) Object.assign(prev, { status: r.status, decidedBy: r.decidedBy });
    }
    this.evict();
    // Rewritten whole, so the next append never lands on a torn last line; each id keeps its chain from pending.
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, [...this.items.values()].flatMap(chain).map(toLine).join(""), { mode: 0o600 });
    renameSync(tmp, file);
  }

  private persist(a: Approval) {
    if (this.file) appendFileSync(this.file, toLine(a), { mode: 0o600 });
  }

  private hash(action: unknown): string {
    return actionHash({ action, binding: this.binding });
  }

  request(action: unknown, meta: { summary: string; usdNotional: number; requestedBy: string; reason: string }): Approval {
    const hash = this.hash(action);
    const open = [...this.items.values()].find((a) => a.actionHash === hash && a.status === "pending" && a.expiresAt > this.now());
    if (open) return open;
    const a: Approval = { id: randomBytes(6).toString("hex"), actionHash: hash, action, binding: this.binding, ...meta, status: "pending", createdAt: this.now(), expiresAt: this.now() + TTL_MS };
    this.persist(a);
    this.items.set(a.id, a);
    this.evict();
    return a;
  }

  decide(id: string, decision: "approved" | "rejected", by: string): Approval | undefined {
    const a = this.items.get(id);
    if (!a || a.status !== "pending" || a.expiresAt <= this.now()) return undefined;
    this.persist({ ...a, status: decision, decidedBy: by });
    a.status = decision;
    a.decidedBy = by;
    return a;
  }

  /** Spends an approval once. True only for the same action, approved, unexpired and unused. */
  consume(id: string, action: unknown): boolean {
    const a = this.items.get(id);
    if (!a || a.status !== "approved" || a.expiresAt <= this.now() || a.actionHash !== this.hash(action)) return false;
    this.persist({ ...a, status: "used" });
    a.status = "used";
    return true;
  }

  /** Single use: only a pending approval can be decided, so a replayed or second link finds nothing. */
  decideByLink(token: string, secret: string, by: string): Approval | undefined {
    const claim = verifyApprovalLinkToken(token, secret, this.now());
    return claim && this.decide(claim.id, claim.decision, by);
  }

  list(): Approval[] {
    const t = this.now();
    return [...this.items.values()].map((a) => (a.status === "pending" && a.expiresAt <= t ? { ...a, status: "rejected" as const, decidedBy: "timeout" } : a)).sort((x, y) => y.createdAt - x.createdAt);
  }

  /** Oldest first, never a live pending one, so a flood of requests cannot grow the store without bound. */
  private evict() {
    const t = this.now();
    for (const [id, a] of this.items) {
      if (this.items.size <= MAX_ITEMS) return;
      if (a.status !== "pending" || a.expiresAt <= t) this.items.delete(id);
    }
  }
}

export type LinkDecision = "approved" | "rejected";
const MIN_LINK_SECRET = 32;
const LINK_ID = /^[A-Za-z0-9_-]{1,64}$/;

const linkMac = (id: string, decision: string, expiresAt: string, secret: string) =>
  createHmac("sha256", secret).update(`mandate-approval-link\n${id}\n${decision}\n${expiresAt}`).digest("base64url");

/** A one-click approve or reject link token (webhook, Telegram, Slack): public fields plus an HMAC-SHA256. */
export function approvalLinkToken(id: string, decision: LinkDecision, expiresAt: number, secret: string): string {
  if (secret.length < MIN_LINK_SECRET) throw new Error(`the approval link secret must be at least ${MIN_LINK_SECRET} characters`);
  if (!LINK_ID.test(id) || !Number.isSafeInteger(expiresAt) || expiresAt < 0) throw new Error("approval link needs a plain id and an integer expiry");
  return `${id}.${decision}.${expiresAt}.${linkMac(id, decision, String(expiresAt), secret)}`;
}

/** The link's claims if its MAC matches and it is unexpired. Decides nothing: link previewers fetch URLs, so decide on a POST. */
export function verifyApprovalLinkToken(token: string, secret: string, now: number): { id: string; decision: LinkDecision; expiresAt: number } | undefined {
  if (secret.length < MIN_LINK_SECRET) return undefined;
  const m = /^([A-Za-z0-9_-]{1,64})\.(approved|rejected)\.(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return undefined;
  const [, id, decision, exp, mac] = m;
  if (!timingSafeEqual(Buffer.from(linkMac(id, decision, exp, secret)), Buffer.from(mac)) || now >= Number(exp)) return undefined;
  return { id, decision: decision as LinkDecision, expiresAt: Number(exp) };
}
