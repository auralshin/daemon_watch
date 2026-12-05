// The eight gates every action passes, whoever sends it: an agent, the UI ticket, a strategy or the simulator.
// Code holds the limits. A fooled model can only send typed intents, and each gate can stop them.
import { join } from "node:path";
import { z } from "zod";
import { KIND_TYPES, VENUE_ID, type Action, type ActionOf, type ActorContext, type Gate, type Pipeline, type PipelineResult, type Portfolio, type VenueAdapter, type VenueId, type VenueKind } from "./types.ts";
import { isExpired } from "./mandate.ts";
import { appendJsonl, loadJsonl, readJsonlTail, type Tail } from "./persist.ts";
import type { ApprovalStore } from "../security/approvals.ts";
import { withoutInvisible } from "../security/sanitize.ts";
import { safeText } from "../security/secrets.ts";

export type AdapterRegistry = Partial<Record<VenueId, VenueAdapter>>;
export type FeedRecord = {
  actor: string;
  kind: "swap" | "lend" | "perp" | "agent" | "admin" | "attack" | "sim";
  status: string;
  summary: string;
  layer?: string;
  reason?: string;
  txHash?: string;
  detail?: unknown;
};

// ---------- gate 1: schema ----------
// Length caps run before any regex, so untrusted input cannot make a pattern slow.
const sym = z.string().max(10).regex(/^[A-Z0-9]{2,10}$/, "ASCII ticker such as USDC");
const amount = z.string().max(40).regex(/^\d{1,30}(\.\d{1,18})?$/, 'decimal string such as "1500"');
const address = z.string().max(42).regex(/^0x[0-9a-fA-F]{40}$/);
const rationale = z.string().max(500).optional();
const venue = z.string().max(32).regex(VENUE_ID, 'venue id such as "aave-v3"');

const swap = z.strictObject({ venue, type: z.literal("swap"), tokenIn: sym, tokenOut: sym, amountIn: amount, recipient: address.optional(), rationale });
const lp = z.strictObject({ venue, type: z.enum(["lp-add", "lp-remove"]), pair: z.tuple([sym, sym]), lowerPx: amount, upperPx: amount, amountUsd: amount, rationale });
const lending = z.strictObject({
  venue,
  type: z.enum(["supply", "withdraw", "borrow", "repay", "collateral"]),
  asset: sym,
  amount: z.union([amount, z.literal("max")]),
  enabled: z.boolean().optional(),
  onBehalfOf: address.optional(),
  rationale,
});
const order = z.strictObject({
  venue,
  type: z.literal("order"),
  market: sym,
  side: z.enum(["buy", "sell"]),
  size: amount,
  orderType: z.enum(["limit", "ioc", "alo"]),
  price: amount.optional(),
  reduceOnly: z.boolean().optional(),
  rationale,
});
const cancel = z.strictObject({ venue, type: z.literal("cancel"), market: sym, cloid: z.string().max(34).regex(/^0x[0-9a-f]{32}$/), rationale });
const leverage = z.strictObject({ venue, type: z.literal("leverage"), market: sym, leverage: z.number().int().min(1).max(50), rationale });

const KIND_SCHEMAS = { spot: z.union([swap, lp]), lending, perp: z.union([order, cancel, leverage]) };
/** Gate 1 for one venue kind: every venue of a kind takes the same typed actions under the same field rules. */
export function ActionSchemaFor<K extends VenueKind>(kind: K): z.ZodType<ActionOf<K>> {
  return KIND_SCHEMAS[kind] as unknown as z.ZodType<ActionOf<K>>;
}
/** Any kind, for edges that validate before the venue is known; the pipeline parses with the venue's own kind. */
export const ActionSchema = z.union([swap, lp, lending, order, cancel, leverage]);

const TOO_DEEP = "\u0000too-deep";
/** Any key or string value carrying invisible characters is an attack, not a typo. Depth-capped: actions are flat. */
function hiddenField(v: unknown, path = "", depth = 0): string | undefined {
  if (depth > 4) return TOO_DEEP;
  if (typeof v === "string") return withoutInvisible(v) === v ? undefined : path || "value";
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      const name = withoutInvisible(k).slice(0, 40);
      if (name !== k) return path ? `${path}.${name}` : name;
      const hit = hiddenField(x, path ? `${path}.${k}` : k, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** One line from the typed fields only, never venue text: approval notices show it to the human. */
export function summarize(a: Partial<Action> | undefined): string {
  if (!a || typeof a !== "object") return "malformed action";
  // Untrusted fields may not print (a string `pair`, an object without toString); the rejection must still be recorded.
  try {
    return summaryOf(a as Record<string, unknown>);
  } catch {
    return "malformed action";
  }
}

function summaryOf(x: Record<string, unknown>): string {
  switch (x.type) {
    case "swap": return `swap ${x.amountIn} ${x.tokenIn} -> ${x.tokenOut} on ${x.venue}`;
    case "order": return `${x.side} ${x.size} ${x.market} ${x.orderType}${x.price ? ` @ ${x.price}` : ""}${x.reduceOnly ? " reduce-only" : ""} on ${x.venue}`;
    case "cancel": return `cancel ${x.market} ${x.cloid} on ${x.venue}`;
    case "leverage": return `set ${x.market} leverage ${x.leverage}x on ${x.venue}`;
    case "lp-add": case "lp-remove": return `${x.type} ${(x.pair as string[] | undefined)?.join("/")} ${x.amountUsd} USD on ${x.venue}`;
    case "collateral": return `${x.enabled ? "enable" : "disable"} ${x.asset} as collateral on ${x.venue}`;
    default: return `${x.type ?? "?"} ${x.amount ?? ""} ${x.asset ?? ""} on ${x.venue ?? "?"}`.replace(/\s+/g, " ").trim();
  }
}

const FEED_KIND = { spot: "swap", lending: "lend", perp: "perp" } as const satisfies Record<VenueKind, FeedRecord["kind"]>;
const KIND_OF_TYPE = new Map<string, VenueKind>(Object.entries(KIND_TYPES).flatMap(([k, ts]) => ts.map((t) => [t, k as VenueKind])));

// riskReducing() lets an action skip expiry, the breaker, exposure, turnover and approvals, so only these may claim it.
export const MAY_REDUCE: Readonly<Record<VenueKind, (a: Action) => boolean>> = {
  spot: (a) => a.type === "lp-remove",
  lending: (a) => a.type === "repay" || a.type === "withdraw",
  perp: (a) => a.type === "cancel" || (a.type === "order" && a.reduceOnly === true),
};
async function reduces(adapter: VenueAdapter, a: Action): Promise<boolean> {
  if (!MAY_REDUCE[adapter.kind](a)) return false;
  try {
    return (await adapter.riskReducing(a)) === true;
  } catch {
    return false;
  }
}

// ---------- gate 2: velocity classes ----------
type RateClass = "take" | "quote" | "reduce";
function rateClass(kind: VenueKind, a: Action, riskReducing: boolean): RateClass {
  if (riskReducing) return "reduce";
  if (kind === "perp" && (a.type === "cancel" || (a.type === "order" && a.orderType === "alo"))) return "quote";
  return "take";
}

// Redact first, then cut, so an RPC key inside an error never reaches the feed or the API.
const errText = (e: unknown) => safeText(e instanceof Error ? e.message : String(e), 300);
const issues = (e: z.ZodError) => safeText(e.issues.slice(0, 3).map((i) => `${i.path.join(".") || "action"}: ${i.message}`).join("; "));

const DAY_MS = 86_400_000;
type TurnoverEvent = { at: number; usd: number; pub: boolean };
const isTurnover = (x: unknown): x is TurnoverEvent => {
  const t = x as TurnoverEvent | null;
  return !!t && typeof t === "object" && Number.isFinite(t.at) && Number.isFinite(t.usd) && t.usd >= 0 && typeof t.pub === "boolean";
};
// No clock at load: drop events a day older than the newest one, which are older still against any later time.
const lastDay = (all: TurnoverEvent[]) => {
  const sorted = all.sort((a, b) => a.at - b.at);
  const last = sorted.at(-1)?.at ?? 0;
  return sorted.filter((t) => last - t.at <= DAY_MS);
};

export function createPipeline(opts: {
  adapters: AdapterRegistry;
  approvals: ApprovalStore;
  portfolio: () => Promise<Portfolio>;
  record?: (e: FeedRecord) => void;
  dryRun: boolean;
  /** Fraction of max_daily_turnover_usd that callers flagged `publicCaller` may use together. */
  publicTurnoverShare?: number;
  /** Keeps the daily turnover across restarts (turnover.jsonl). One directory per environment and account. */
  dataDir?: string;
}): Pipeline & { turnoverUsd(now: number): number } {
  const hits = new Map<string, number[]>();
  const turnoverFile = opts.dataDir === undefined ? undefined : join(opts.dataDir, "turnover.jsonl");
  const turnover: TurnoverEvent[] = turnoverFile ? loadJsonl(turnoverFile, isTurnover, lastDay) : [];
  let unsaved: string | undefined;
  let tail: Tail | undefined;
  // Other processes on this state dir (the TUI, mandate mcp, -p, the SDK) append their fills to the same log.
  const syncTurnover = () => {
    if (!turnoverFile || unsaved) return;
    const r = readJsonlTail(turnoverFile, isTurnover, tail);
    if (r.reset) turnover.length = 0;
    turnover.push(...r.records);
    tail = r.tail;
  };
  // Gate 4 reads state that only changes at submit, so executes run one at a time or parallel calls all pass it.
  let queue: Promise<unknown> = Promise.resolve();
  // Own properties only: "constructor" is a valid venue id and every plain object inherits one.
  const adapterOf = (id: unknown): VenueAdapter | undefined => (typeof id === "string" && Object.hasOwn(opts.adapters, id) ? opts.adapters[id] : undefined);
  /** Feed kind from the venue's adapter, else from the action type, for rejections of unparsed input. */
  const feedKind = (a: unknown): FeedRecord["kind"] => {
    const x = (a && typeof a === "object" ? a : {}) as { venue?: unknown; type?: unknown };
    const kind = adapterOf(x.venue)?.kind ?? (typeof x.type === "string" ? KIND_OF_TYPE.get(x.type) : undefined);
    return kind && Object.hasOwn(FEED_KIND, kind) ? FEED_KIND[kind] : "swap";
  };

  const used = (key: string, now: number) => {
    const list = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
    hits.set(key, list);
    return list.length;
  };
  const turnover24h = (now: number, pubOnly = false) => {
    while (turnover.length && now - turnover[0].at > DAY_MS) turnover.shift();
    return turnover.reduce((s, t) => (pubOnly && !t.pub ? s : s + t.usd), 0);
  };

  async function run(raw: unknown, ctx: ActorContext & { approvalId?: string }, execute: boolean): Promise<PipelineResult> {
    const gates: Gate[] = [];
    const now = ctx.clock.now();
    const m = ctx.mandate;
    const fail = (n: number, name: string, detail: string, extra: Partial<PipelineResult> = {}): PipelineResult => {
      gates.push({ n, name, pass: false, detail });
      return { status: "rejected", gates, reason: detail, ...extra };
    };
    const pass = (n: number, name: string, detail: string) => gates.push({ n, name, pass: true, detail });

    // 1. schema
    const hidden = hiddenField(raw);
    if (hidden) return fail(1, "schema", hidden === TOO_DEEP ? "action is nested too deeply" : `hidden characters in field "${hidden}"`);
    const id = raw && typeof raw === "object" ? (raw as { venue?: unknown }).venue : undefined;
    const adapter = adapterOf(id);
    if (!adapter) {
      const loose = ActionSchema.safeParse(raw);
      if (!loose.success) return fail(1, "schema", issues(loose.error));
      return fail(1, "schema", `venue ${loose.data.venue} is not connected`, { action: loose.data as Action });
    }
    const schema = Object.hasOwn(KIND_SCHEMAS, adapter.kind) ? ActionSchemaFor(adapter.kind) : undefined;
    if (!schema) return fail(1, "schema", `venue ${adapter.id} has no known kind`);
    const kindTypes: readonly string[] = KIND_TYPES[adapter.kind];
    if (!kindTypes.includes((raw as { type?: unknown }).type as string)) return fail(1, "schema", `${adapter.id} is a ${adapter.kind} venue; it takes ${kindTypes.join(", ")}`);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return fail(1, "schema", issues(parsed.error));
    const action = parsed.data as Action;
    if (!(adapter.types as readonly string[]).includes(action.type)) return fail(1, "schema", `${action.venue} does not accept ${action.type}`, { action });
    const reducing = await reduces(adapter, action);
    pass(1, "schema", `typed ${action.venue} ${action.type}`);

    // 2. velocity
    const cls = rateClass(adapter.kind, action, reducing);
    const limit = cls === "take" ? m.portfolio.max_actions_per_minute : cls === "quote" ? m.portfolio.max_actions_per_minute * 10 : 120;
    const key = `${ctx.actor}:${cls}`;
    const n = used(key, now);
    if (n >= limit) return fail(2, "rate limit", `${n} ${cls} actions in the last minute, limit ${limit}`, { action });
    if (execute) hits.get(key)!.push(now);
    pass(2, "rate limit", `${n}/${limit} ${cls} actions this minute`);

    // 3. policy
    if (isExpired(m, now) && !reducing) return fail(3, "policy", `mandate expired ${m.expires}`, { action });
    if (!Object.hasOwn(m.venues, action.venue) || !m.venues[action.venue]) return fail(3, "policy", `${action.venue} is not in the mandate`, { action });
    let pol;
    try {
      pol = await adapter.policy(action, ctx);
    } catch (e) {
      return fail(3, "policy", `policy check failed, failing closed: ${errText(e)}`, { action });
    }
    if (!pol.pass) return fail(3, "policy", pol.detail, { action, nearest: pol.nearest });
    pass(3, "policy", pol.detail);

    // 4. risk: venue, then portfolio
    let usdNotional = 0;
    try {
      const r = await adapter.risk(action, ctx);
      if (!r.pass) return fail(4, "risk", r.detail, { action, nearest: r.nearest });
      // risk() re-reads the venue, so a cached "reduces" made stale by a fill since the last read shows up here.
      if (reducing && !(await reduces(adapter, action))) return fail(4, "risk", "on a fresh read this action no longer reduces risk; send it again for the full checks", { action });
      const usd = r.usdNotional ?? 0;
      if (!(Number.isFinite(usd) && usd >= 0)) throw new Error(`${adapter.id} reported an invalid USD notional`);
      const delta = r.exposureDeltaUsd ?? usd;
      if (!(Math.abs(delta) <= usd)) throw new Error(`${adapter.id} reported an exposure change outside ±$${Math.round(usd)}`);
      usdNotional = usd;
      syncTurnover();
      const publicCap = m.portfolio.max_daily_turnover_usd * (opts.publicTurnoverShare ?? 1);
      if (ctx.publicCaller && !(turnover24h(now, true) + usdNotional <= publicCap))
        return fail(4, "risk", `public callers' share of the daily turnover ($${Math.round(publicCap)}) would be exceeded; try again later`, { action });
      if (!reducing) {
        if (unsaved) return fail(4, "risk", `the turnover log could not be written (${unsaved}); failing closed until restart`, { action });
        const pf = await opts.portfolio();
        if (pf.risk.breaker === "tripped") return fail(4, "risk", `24h drawdown ${pf.risk.drawdown24hPct.toFixed(2)}% hit the ${m.portfolio.max_drawdown_24h_pct}% breaker; only risk-reducing actions allowed`, { action });
        // Only added exposure counts, so an exit is never trapped at the cap.
        if (delta > 0 && !(pf.grossExposureUsd + delta <= m.portfolio.max_gross_exposure_usd))
          return fail(4, "risk", `gross exposure would be $${Math.round(pf.grossExposureUsd + delta)}, cap $${m.portfolio.max_gross_exposure_usd}`, { action });
        if (!(turnover24h(now) + usdNotional <= m.portfolio.max_daily_turnover_usd)) return fail(4, "risk", `daily turnover cap $${m.portfolio.max_daily_turnover_usd} would be exceeded`, { action });
      }
      pass(4, "risk", r.detail);
    } catch (e) {
      if (!reducing) return fail(4, "risk", `risk input unavailable, failing closed: ${errText(e)}`, { action });
      pass(4, "risk", `risk input unavailable, allowed because the action reduces risk: ${errText(e)}`);
    }

    // Soft limit: above the auto-approve size a human approves this exact action.
    const bound = { action: { ...action, rationale: undefined }, mandateHash: ctx.mandateHash, version: m.version };
    const needsApproval = !reducing && usdNotional > m.portfolio.auto_approve_below_usd;
    if (needsApproval && execute) {
      if (!ctx.approvalId || !opts.approvals.consume(ctx.approvalId, bound)) {
        const a = opts.approvals.request(bound, { summary: summarize(action), usdNotional, requestedBy: ctx.actor, reason: `above auto-approve size $${m.portfolio.auto_approve_below_usd}` });
        gates.push({ n: 4, name: "approval", pass: false, detail: `$${Math.round(usdNotional)} is above the auto-approve size; held for a human (approval ${a.id})` });
        opts.record?.({ actor: ctx.actor, kind: FEED_KIND[adapter.kind], status: "needs-approval", summary: summarize(action), layer: "approval queue", reason: `approval ${a.id}`, detail: { gates } });
        return { status: "needs-approval", gates, action, usdNotional, approvalId: a.id, reason: "needs human approval" };
      }
      pass(4, "approval", `approved by a human (approval ${ctx.approvalId})`);
    }

    // 5-6. build and simulate
    let built;
    try {
      built = await adapter.build(action, ctx);
      pass(5, "build", built.summary);
      const sim = await adapter.simulate(built, ctx);
      if (!sim.pass) return fail(6, "simulate", sim.detail, { action, usdNotional });
      pass(6, "simulate", sim.detail);
    } catch (e) {
      return fail(gates.length >= 5 ? 6 : 5, gates.length >= 5 ? "simulate" : "build", errText(e), { action, usdNotional });
    }

    const result: PipelineResult = { status: "previewed", gates, action, usdNotional, ...(needsApproval && !execute ? { reason: "will need human approval to execute" } : {}) };
    if (!execute) return result;
    if (opts.dryRun) {
      opts.record?.({ actor: ctx.actor, kind: FEED_KIND[adapter.kind], status: "dry-run", summary: summarize(action), reason: "all gates passed; dry-run mode", detail: { gates } });
      return { ...result, status: "dry-run" };
    }

    // 7-8. submit and reconcile
    try {
      const sub = await adapter.submit(built, ctx);
      pass(7, "submit", sub.txHash ? `signed ${sub.txHash}` : `submitted ${sub.ref}`);
      const rec = await adapter.reconcile(sub, built, ctx);
      gates.push({ n: 8, name: "reconcile", pass: rec.pass, detail: rec.detail });
      if (!rec.pass) {
        opts.record?.({ actor: ctx.actor, kind: FEED_KIND[adapter.kind], status: "reverted", summary: summarize(action), layer: `${action.venue} (on-chain or venue)`, reason: rec.detail, txHash: sub.txHash, detail: { gates } });
        return { ...result, status: "reverted", gates, txHash: sub.txHash, ref: sub.ref, reason: rec.detail };
      }
      const ev = { at: now, usd: usdNotional, pub: !!ctx.publicCaller };
      // With a log, the next read of it counts this fill. A failed write must not report the fill as an error; gate 4 fails closed instead.
      if (!turnoverFile) turnover.push(ev);
      else try {
        appendJsonl(turnoverFile, ev);
      } catch (e) {
        unsaved = errText(e);
        turnover.push(ev);
      }
      opts.record?.({ actor: ctx.actor, kind: FEED_KIND[adapter.kind], status: "executed", summary: summarize(action), reason: rec.detail, txHash: sub.txHash, detail: { gates, fill: rec.fill } });
      return { ...result, status: "executed", gates, txHash: sub.txHash, ref: sub.ref, fill: rec.fill };
    } catch (e) {
      const reason = errText(e);
      opts.record?.({ actor: ctx.actor, kind: FEED_KIND[adapter.kind], status: "error", summary: summarize(action), layer: "submit", reason });
      return { ...result, status: "error", gates, reason };
    }
  }

  return {
    /** Today's turnover as gate 4 counts it, including fills saved before a restart or by another process. */
    turnoverUsd(now: number) {
      try {
        syncTurnover();
      } catch {
        // A bad log line fails gate 4 closed; the display keeps what was read.
      }
      return turnover24h(now);
    },
    preview: (raw, ctx) => run(raw, ctx, false),
    async execute(raw, ctx) {
      const turn = queue.then(() => run(raw, ctx, true));
      queue = turn.catch(() => undefined);
      const r = await turn;
      if (r.status === "rejected") {
        const failed = r.gates.find((g) => !g.pass);
        const a = r.action ?? (raw as Partial<Action>);
        opts.record?.({
          actor: ctx.actor,
          kind: feedKind(a),
          status: "rejected",
          summary: summarize(a),
          layer: failed ? `harness gate ${failed.n} (${failed.name})` : "harness",
          reason: failed?.detail,
          detail: { gates: r.gates, nearest: r.nearest },
        });
      }
      return r;
    },
  };
}
