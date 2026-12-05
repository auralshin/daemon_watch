// Pure pieces of the server's web API (mandate serve): trade analytics, saved CLI sessions, the agent-run token rule
// and the approval link page. server.ts parses its environment at import, so these live here, where tests reach them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionStore } from "../agent/store.ts";
import { summarize } from "../core/pipeline.ts";
import type { PipelineResult } from "../core/types.ts";
import { decodeRevert } from "../venues/revert.ts";
import { oneLine } from "../security/sanitize.ts";

const MAX_FILLS = 500;
type Slip = { t: number; venue: string; summary: string; expected: number; actual: number; driftBps: number };

/** Execute results: rejections by venue and first failed gate, and fills whose venue reports drift vs its simulation. */
export function createAnalytics(venues: readonly string[]) {
  const rejected = new Map<string, { gate: number; name: string; venue: string; count: number }>();
  const slippage: Slip[] = [];
  return {
    add(r: PipelineResult, raw: unknown, t: number) {
      const id = (r.action ?? (raw as { venue?: unknown } | null | undefined))?.venue;
      // Unknown ids share one row, so callers cannot grow the table with made-up venues.
      const venue = typeof id === "string" && venues.includes(id) ? id : "(other)";
      if (r.status === "rejected") {
        const g = r.gates.find((x) => !x.pass);
        if (!g) return;
        const key = `${venue}\n${g.n}\n${g.name}`;
        const row = rejected.get(key) ?? { gate: g.n, name: g.name, venue, count: 0 };
        row.count++;
        rejected.set(key, row);
      } else if (r.status === "executed") {
        const driftBps = Number(r.fill?.driftBps);
        const actual = Number(r.fill?.amountOut);
        if (!Number.isFinite(driftBps) || driftBps >= 10_000 || !(actual > 0)) return;
        // Venues report the drift in bps of their simulated output, not that output, so it is recovered from the two.
        slippage.push({ t, venue, summary: summarize(r.action), expected: actual / (1 - driftBps / 10_000), actual, driftBps });
        if (slippage.length > MAX_FILLS) slippage.shift();
      }
    },
    view(feed: readonly { layer?: string }[]) {
      const layers = new Map<string, number>();
      for (const e of feed) if (e.layer) layers.set(e.layer, (layers.get(e.layer) ?? 0) + 1);
      const gateRejections = [...rejected.values()].map((r) => ({ ...r })).sort((a, b) => b.count - a.count);
      return {
        gateRejections,
        layers: [...layers].map(([layer, count]) => ({ layer, count })).sort((a, b) => b.count - a.count),
        slippage: [...slippage],
        // The names the web terminal's parser reads today.
        rejections: gateRejections,
        fills: slippage.map((s) => ({ venue: s.venue, at: s.t, summary: s.summary, simulated: s.expected, reconciled: s.actual, driftBps: s.driftBps })),
      };
    },
  };
}

/** Newest first, with the fields agent/store.ts SessionInfo carries too. */
export function sessionList(dir: string) {
  const store = sessionStore(dir);
  return store.list().slice(0, 100).flatMap((s) => {
    try {
      const last = store.load(s.id).turns.at(-1)?.text ?? "";
      return [{ id: s.id, startedAt: s.createdAt, model: s.model, turns: s.messages, lastMessage: oneLine(last).slice(0, 200), createdAt: s.createdAt, updatedAt: s.updatedAt, provider: s.provider, messages: s.messages, title: s.title }];
    } catch {
      return [];
    }
  });
}

/** One session's prose turns with their times; the store checks the id and header first. */
export function sessionEntries(dir: string, id: string) {
  const s = sessionStore(dir).load(id);
  const entries: { t: number; role: "user" | "assistant"; text: string }[] = [];
  let head = false;
  for (const line of readFileSync(join(dir, `${id}.jsonl`), "utf8").split("\n")) {
    let r: { type?: unknown; id?: unknown; role?: unknown; text?: unknown; at?: unknown };
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!head) head = r?.type === "session" && r.id === id;
    else if (r?.type === "message" && (r.role === "user" || r.role === "assistant") && typeof r.text === "string" && Number.isFinite(r.at))
      entries.push({ t: r.at as number, role: r.role, text: r.text.slice(0, 20_000) });
  }
  return { id, entries, createdAt: s.createdAt, updatedAt: s.updatedAt, provider: s.provider, model: s.model, turns: s.turns };
}

/** A run that can trade for real or reach mainnet needs the agent or admin token (admin already executes from the ticket); an unset token admits no one. */
export function agentRunAllowed(c: { dryRun: boolean; allowMainnet: boolean; agentToken: string; adminToken: string }, bearer: (token: string) => boolean): boolean {
  return (c.dryRun && !c.allowMainnet) || bearer(c.agentToken) || bearer(c.adminToken);
}

/** One shared read per `ttlMs`. `write` clears on both sides of a change: a read that lands mid-change may have cached the old value. */
export function cachedRead<T>(load: () => Promise<T>, ttlMs: number, now: () => number = Date.now) {
  let hit: { at: number; value: Promise<T> } | undefined;
  const clear = () => void (hit = undefined);
  return {
    get(): Promise<T> {
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const mine = (hit = { at: now(), value: load() });
      mine.value.catch(() => hit === mine && clear());
      return mine.value;
    },
    async write<R>(change: () => Promise<R>): Promise<R> {
      clear();
      try {
        return await change();
      } finally {
        clear();
      }
    },
  };
}

/** GET /api/orders: resting orders as each venue reports them now. The feed cannot see an order fill later, the venue can. */
export async function openOrdersView(adapters: Partial<Record<string, object>>): Promise<{ orders: ({ venue: string } & Record<string, unknown>)[] }> {
  const lists = await Promise.all(
    Object.entries(adapters).map(async ([venue, a]) => {
      const read = (a as { openOrders?: () => Promise<Record<string, unknown>[]> } | undefined)?.openOrders;
      return read ? (await read.call(a)).map((o) => ({ venue, ...o })) : [];
    }),
  );
  return { orders: lists.flat() };
}

/** GET /api/watch: off is a 200, so a browser polling it logs no error. */
export const watchView = <T extends object>(watcher: { status(): T } | undefined): T | { configured: false } => (watcher ? watcher.status() : { configured: false });

/** The approval link's token from the confirm page's form post, or from a JSON body. */
export function linkToken(body: string, contentType: string | undefined): string | undefined {
  try {
    const t = /^application\/json/i.test(contentType ?? "") ? (JSON.parse(body) as { token?: unknown }).token : new URLSearchParams(body).get("token");
    return typeof t === "string" ? t : undefined;
  } catch {
    return undefined;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** No script: the GET shows this page and only its form's POST decides, because link previewers fetch GET URLs. */
export function approvePage(o: { title: string; lines: string[]; token?: string; decision?: "approved" | "rejected" }): string {
  const form = o.token
    ? `<form method="post" action="/approve"><input type="hidden" name="token" value="${esc(o.token)}"><button type="submit">${o.decision === "approved" ? "Approve" : "Reject"}</button></form>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(o.title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 16px}button{font:inherit;padding:8px 24px}</style></head><body><h1>${esc(o.title)}</h1>${o.lines.map((l) => `<p>${esc(l)}</p>`).join("")}${form}</body></html>`;
}

/** Unpausing widens what the agent may do, so with a timelock delay the direct call reverts NeedsTimelock; say what works. */
export function resumeBlocked(e: unknown, registry: string): string | undefined {
  if (decodeRevert(e).name !== "NeedsTimelock") return undefined;
  return `The registry timelock is on, so resuming is queued: from the owner key call queue(setPaused(<agent account>, false)) on ${registry}, wait the delay, call execute with the same data, then resume here again. A new pause voids the queue. The kill switch stays on.`;
}
