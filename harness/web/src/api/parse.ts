// Edge parsers for endpoints whose server side is newer than this UI: a wrong shape throws (shown as an error),
// a bad row is dropped, and nothing untyped reaches a screen.
import type { Analytics, Channel, ChannelResult, HlNetwork, MandateSigCheck, SavedSession, SessionInfo, SessionTurn, TriggerStatus, WatchStatus } from "./types.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string";
const numOrNull = (v: unknown): number | null => (num(v) ? v : null);
const strOrNull = (v: unknown): string | null => (str(v) ? v : null);
const optStr = (v: unknown): string | undefined => (str(v) ? v : undefined);
const bad = (what: string): never => {
  throw new Error(`unexpected response from ${what}`);
};

/** agent/store.ts session ids; checked before an id goes into a URL. */
export const isSessionId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{12}$/.test(id);

export function parseSessions(raw: unknown): SessionInfo[] {
  if (!Array.isArray(raw)) return bad("/api/sessions");
  return raw.flatMap((s): SessionInfo[] =>
    isObj(s) && isSessionId(s.id) && num(s.createdAt) && num(s.updatedAt)
      ? [{ id: s.id, createdAt: s.createdAt, updatedAt: s.updatedAt, provider: optStr(s.provider), model: optStr(s.model), messages: num(s.messages) ? s.messages : 0, title: str(s.title) ? s.title : "" }]
      : [],
  );
}

export function parseSession(raw: unknown): SavedSession {
  if (!isObj(raw) || !isSessionId(raw.id) || !num(raw.createdAt) || !Array.isArray(raw.turns)) return bad("/api/sessions/:id");
  const turns = raw.turns.flatMap((t): SessionTurn[] => (isObj(t) && (t.role === "user" || t.role === "assistant") && str(t.text) ? [{ role: t.role, text: t.text }] : []));
  return { id: raw.id, createdAt: raw.createdAt, updatedAt: num(raw.updatedAt) ? raw.updatedAt : raw.createdAt, provider: optStr(raw.provider), model: optStr(raw.model), turns };
}

const count = (v: unknown) => (isObj(v) && num(v.used) && num(v.limit) ? { used: v.used, limit: v.limit } : null);

/** null when the server reports watch mode is not configured. */
export function parseWatch(raw: unknown): WatchStatus | null {
  if (isObj(raw) && raw.configured === false) return null;
  if (!isObj(raw) || typeof raw.running !== "boolean" || !isObj(raw.budget) || !Array.isArray(raw.triggers)) return bad("/api/watch");
  const b = raw.budget;
  const llmRuns = count(b.llmRuns);
  const actions = count(b.actions);
  if (!llmRuns || !actions) return bad("/api/watch");
  const triggers = raw.triggers.flatMap((t): TriggerStatus[] =>
    isObj(t) && str(t.id) && str(t.kind)
      ? [{ id: t.id, kind: t.kind, value: numOrNull(t.value), firing: t.firing === true, lastFiredAt: numOrNull(t.lastFiredAt), cooldownUntil: numOrNull(t.cooldownUntil), error: strOrNull(t.error) }]
      : [],
  );
  const r = raw.lastRun;
  const lastRun = isObj(r) && num(r.at) ? { at: r.at, triggers: Array.isArray(r.triggers) ? r.triggers.filter(str) : [], ok: r.ok === true, error: strOrNull(r.error) } : null;
  return {
    running: raw.running,
    busy: raw.busy === true,
    intervalMs: num(raw.intervalMs) ? raw.intervalMs : 0,
    lastTickAt: numOrNull(raw.lastTickAt),
    lastError: strOrNull(raw.lastError),
    budget: { day: str(b.day) ? b.day : "", llmRuns, actions, error: strOrNull(b.error) },
    triggers,
    lastRun,
  };
}

export function parseAnalytics(raw: unknown): Analytics {
  if (!isObj(raw) || !Array.isArray(raw.rejections) || !Array.isArray(raw.fills)) return bad("/api/analytics");
  return {
    rejections: raw.rejections.flatMap((r): Analytics["rejections"] =>
      isObj(r) && str(r.venue) && num(r.gate) && num(r.count) && r.count > 0 ? [{ venue: r.venue, gate: r.gate, name: str(r.name) ? r.name : "", count: r.count }] : [],
    ),
    fills: raw.fills.flatMap((f): Analytics["fills"] =>
      isObj(f) && str(f.venue) && num(f.at) && num(f.simulated) && num(f.reconciled) && num(f.driftBps)
        ? [{ venue: f.venue, at: f.at, summary: str(f.summary) ? f.summary : "", simulated: f.simulated, reconciled: f.reconciled, driftBps: f.driftBps }]
        : [],
    ),
  };
}

const CHANNELS: readonly Channel[] = ["webhook", "telegram", "slack"];
const isChannel = (v: unknown): v is Channel => CHANNELS.includes(v as Channel);

/** Approval `notified`; undefined when the server sent none. */
export function parseNotified(raw: unknown): ChannelResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((r): ChannelResult[] => (isObj(r) && isChannel(r.channel) && typeof r.ok === "boolean" ? [{ channel: r.channel, ok: r.ok, status: num(r.status) ? r.status : undefined, error: optStr(r.error) }] : []));
}

/** /api/state `notify.channels`; undefined when the server does not report it. */
export const parseChannels = (raw: unknown): Channel[] | undefined => (isObj(raw) && Array.isArray(raw.channels) ? raw.channels.filter(isChannel) : undefined);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Mandate `signature`; undefined when absent or malformed, so the screen says "not reported". */
export function parseSigCheck(raw: unknown): MandateSigCheck | undefined {
  if (!isObj(raw)) return undefined;
  if (raw.ok === true && str(raw.signer) && ADDRESS.test(raw.signer) && num(raw.chainId) && str(raw.account) && ADDRESS.test(raw.account) && str(raw.registry) && ADDRESS.test(raw.registry))
    return { ok: true, signer: raw.signer as `0x${string}`, chainId: raw.chainId, account: raw.account as `0x${string}`, registry: raw.registry as `0x${string}` };
  if (raw.ok === false && str(raw.reason)) return { ok: false, reason: raw.reason };
  return undefined;
}

/** The Hyperliquid venue's network, from `env.hyperliquidNetwork` or a top-level `hyperliquidNetwork`. */
export function venueNetwork(state: { env?: { hyperliquidNetwork?: unknown }; hyperliquidNetwork?: unknown }): HlNetwork | undefined {
  const n = state.env?.hyperliquidNetwork ?? state.hyperliquidNetwork;
  return n === "mainnet" || n === "testnet" ? n : undefined;
}
