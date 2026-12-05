// Pieces of the HTTP server that hold its abuse limits. No config or chain imports, so they are tested without booting it.
import type { IncomingMessage } from "node:http";
import type { PipelineResult, VenueId } from "../core/types.ts";
import type { PaperHandle, RunResult } from "../sim/types.ts";

/** Sliding-window caps per IP and for everyone. The per-IP cap goes first: a request it refuses never spends the global budget. */
export function createLimiter(now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  const over = (key: string, max: number, windowMs: number) => {
    const t = now();
    const list = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
    if (list.length >= max) return true;
    list.push(t);
    hits.set(key, list);
    return false;
  };
  return {
    over: (bucket: string, ip: string, l: { perMinute: number; perHour: number }) => over(`${bucket}:${ip}`, l.perMinute, 60_000) || over(`${bucket}:*`, l.perHour, 3_600_000),
    /** Drop idle keys so a spray of addresses cannot grow the map without bound. */
    sweep() {
      const t = now();
      for (const [k, list] of hits) if (!list.some((x) => t - x < 3_600_000)) hits.delete(k);
    },
  };
}

/** Without a proxy in front, X-Forwarded-For is whatever the client wrote; behind one, its rightmost entry is the one the proxy appended. */
export function clientIp(req: Pick<IncomingMessage, "headers" | "socket">, trustProxy: boolean): string {
  const forwarded = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim() : "";
  return forwarded || req.socket.remoteAddress || "";
}

const isLoopback = (addr: string | undefined) => !!addr && (addr === "::1" || /^(::ffff:)?127\./.test(addr));
/** On this machine: a loopback socket with no proxy header, since a local reverse proxy or tunnel makes remote callers look local. */
export const isLocalCaller = (req: Pick<IncomingMessage, "headers" | "socket">) =>
  isLoopback(req.socket.remoteAddress) && !req.headers["x-forwarded-for"] && !req.headers.forwarded;

/** A cross-site page can POST text/plain without a preflight; application/json needs one, which this server never grants. */
export const isJsonType = (contentType: string | undefined) => /^application\/json\s*(;|$)/i.test(contentType ?? "");

const MAX_POINTS = 2000;
const MAX_TRADES = 1000;

/** Every nth point plus the last, at most `max` points. */
export function downsample<T>(xs: T[], max = MAX_POINTS): T[] {
  if (xs.length <= max) return xs;
  const step = Math.ceil(xs.length / (max - 1));
  const out = xs.filter((_, i) => i % step === 0);
  if (out.at(-1) !== xs.at(-1)) out.push(xs.at(-1)!);
  return out;
}

/** What the server keeps of a backtest, bounded whatever the bar count. `tradesTotal` is the true number of intents. */
export function trimRun(r: RunResult): RunResult & { tradesTotal: number } {
  return {
    ...r,
    equity: downsample(r.equity),
    drawdown: downsample(r.drawdown),
    ...(r.baseline ? { baseline: downsample(r.baseline) } : {}),
    trades: r.trades.slice(-MAX_TRADES),
    tradesTotal: r.trades.length,
  };
}

type SseClient = { res: { writableLength: number; write(chunk: string): unknown; destroy(): unknown } };
const MAX_BUFFERED = 1_000_000;

/** A client that stops reading is dropped instead of buffering every later frame in server memory. */
export function sendFrame<C extends SseClient>(clients: Set<C>, c: C, frame: string) {
  if (c.res.writableLength > MAX_BUFFERED) {
    clients.delete(c);
    c.res.destroy();
    return;
  }
  c.res.write(frame);
}

/** Adds a paper session that stops itself after `lifetimeMs`; past `max` entries only stopped sessions are evicted. */
export function addPaper(map: Map<string, PaperHandle>, h: PaperHandle, max: number, lifetimeMs: number) {
  map.set(h.id, h);
  setTimeout(() => h.stop(), lifetimeMs).unref();
  for (const [id, x] of map) {
    if (map.size <= max) break;
    if (!x.snapshot().running) map.delete(id);
  }
}

/** Utilisation for the Mandate screen, counted the way the gates count: gate 2 per actor, gate 4 from executed notional. */
export function createUsage() {
  const actions: { at: number; actor: string }[] = [];
  const executed: { at: number; venue: VenueId; usd: number }[] = [];
  return {
    add(r: PipelineResult, actor: string, now: number) {
      if (r.gates.some((g) => g.n === 2 && g.pass)) actions.push({ at: now, actor });
      if (r.status === "executed" && r.action) executed.push({ at: now, venue: r.action.venue, usd: r.usdNotional ?? 0 });
    },
    view(now: number) {
      while (actions.length && now - actions[0].at > 60_000) actions.shift();
      while (executed.length && now - executed[0].at > 86_400_000) executed.shift();
      const perActor = new Map<string, number>();
      for (const a of actions) perActor.set(a.actor, (perActor.get(a.actor) ?? 0) + 1);
      return {
        /** The busiest actor, since the limit is per actor. */
        actionsLastMinute: Math.max(0, ...perActor.values()),
        turnoverUsd: executed.reduce((s, e) => s + e.usd, 0),
        /** Last trade with a notional: a cancel (usd 0) does not hide it. */
        tradeUsd: (venue: VenueId) => executed.findLast((e) => e.venue === venue && e.usd > 0)?.usd,
      };
    },
  };
}
