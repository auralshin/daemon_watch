// The audit feed: every gate decision, agent step and operator action, in order. Text is cleaned on the way in,
// because summaries can quote the very input that was rejected for carrying hidden characters, and errors can echo secrets.
import type { FeedRecord } from "../core/pipeline.ts";
import { oneLine } from "../security/sanitize.ts";
import { cleanDeep, envSecrets, safeText } from "../security/secrets.ts";

export type FeedEntry = FeedRecord & { id: number; time: string };

const MAX_ENTRIES = 500;
const entries: FeedEntry[] = [];
const listeners = new Set<(e: FeedEntry) => void>();
let nextId = 1;

export function record(e: FeedRecord): FeedEntry {
  const secrets = envSecrets();
  const line = (s: string, max: number) => oneLine(safeText(s, max, secrets));
  const entry: FeedEntry = {
    ...e,
    id: nextId++,
    time: new Date().toISOString(),
    actor: line(e.actor, 80),
    status: line(e.status, 30),
    summary: line(e.summary, 300),
    layer: e.layer === undefined ? undefined : line(e.layer, 120),
    reason: e.reason === undefined ? undefined : safeText(e.reason, 1000, secrets),
    detail: cleanDeep(e.detail, secrets),
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.shift();
  console.error(`[feed] ${entry.actor} ${entry.status} ${entry.summary}${entry.reason ? ` - ${oneLine(entry.reason).slice(0, 200)}` : ""}`);
  for (const fn of listeners) fn(entry);
  return entry;
}

export function feedSince(afterId: number): FeedEntry[] {
  return entries.filter((e) => e.id > afterId);
}

export const lastFeedId = () => nextId - 1;

/** For the SSE stream. Returns the unsubscribe function. */
export function onFeed(fn: (e: FeedEntry) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
