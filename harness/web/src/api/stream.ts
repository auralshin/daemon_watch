// One EventSource for the whole app, multiplexed by event name. The browser resends Last-Event-ID on its
// own reconnects; when the source dies for good we re-create it and backfill the feed from /api/feed?after=.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { api } from "./client.ts";
import type { FeedEntry, StreamEventName, StreamEvents } from "./types.ts";

export type StreamStatus = { state: "idle" | "connecting" | "open" | "down"; lastEventAt: number | null; lastFeedId: number };

const NAMES: StreamEventName[] = ["feed", "agent", "agent-done", "sim", "portfolio"];
const FEED_CAP = 300;

let es: EventSource | null = null;
let users = 0;
let backoff = 1000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let status: StreamStatus = { state: "idle", lastEventAt: null, lastFeedId: 0 };
const handlers = new Map<StreamEventName, Set<(data: never) => void>>();
const statusListeners = new Set<() => void>();
const feedListeners = new Set<() => void>();
let feed: FeedEntry[] = [];

function setStatus(p: Partial<StreamStatus>) {
  status = { ...status, ...p };
  for (const l of statusListeners) l();
}

/** Merges by id. Ids and times rise together within one server run, so a lower id with a later time means it restarted: drop the old rows. */
export function mergeFeed(held: readonly FeedEntry[], entries: readonly FeedEntry[]): FeedEntry[] {
  const newest = held[held.length - 1];
  const restarted = !!newest && entries.some((e) => e?.id <= newest.id && Date.parse(e.time) > Date.parse(newest.time));
  const byId = new Map(restarted ? [] : held.map((e) => [e.id, e]));
  for (const e of entries) if (typeof e?.id === "number") byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-FEED_CAP);
}

function addFeed(entries: FeedEntry[]) {
  if (!entries.length) return;
  feed = mergeFeed(feed, entries);
  const last = feed[feed.length - 1]?.id ?? 0;
  if (last !== status.lastFeedId) setStatus({ lastFeedId: last });
  for (const l of feedListeners) l();
}

async function backfill() {
  try {
    addFeed(await api.feed(status.lastFeedId));
  } catch {
    // server down: the poll or the next reconnect retries
  }
}

function dispatch(name: StreamEventName, ev: MessageEvent) {
  let data: unknown;
  try {
    data = JSON.parse(String(ev.data));
  } catch {
    return;
  }
  setStatus({ lastEventAt: Date.now() });
  if (name === "feed") addFeed([data as FeedEntry]);
  for (const h of handlers.get(name) ?? []) (h as (d: unknown) => void)(data);
}

function open() {
  if (es || users === 0) return;
  clearTimeout(retryTimer);
  const src = new EventSource("/api/stream");
  es = src;
  setStatus({ state: "connecting" });
  src.onopen = () => {
    backoff = 1000;
    setStatus({ state: "open" });
    clearInterval(pollTimer);
    pollTimer = undefined;
  };
  src.onerror = () => {
    if (src.readyState !== EventSource.CLOSED) return setStatus({ state: "connecting" });
    es = null;
    setStatus({ state: "down" });
    // Poll the feed while the stream is down, so the audit view never freezes.
    pollTimer ??= setInterval(backfill, 3000);
    retryTimer = setTimeout(() => {
      open();
      void backfill();
    }, backoff);
    backoff = Math.min(backoff * 2, 15_000);
  };
  for (const n of NAMES) src.addEventListener(n, (ev) => dispatch(n, ev as MessageEvent));
}

function retain(): () => void {
  users++;
  open();
  return () => {
    if (--users > 0) return;
    es?.close();
    es = null;
    clearTimeout(retryTimer);
    clearInterval(pollTimer);
    pollTimer = undefined;
    setStatus({ state: "idle" });
  };
}

/** Non-React subscription to one event type; keeps the shared source open while subscribed. */
export function onStream<K extends StreamEventName>(name: K, cb: (data: StreamEvents[K]) => void): () => void {
  let set = handlers.get(name);
  if (!set) handlers.set(name, (set = new Set()));
  set.add(cb as (d: never) => void);
  const release = retain();
  return () => {
    set.delete(cb as (d: never) => void);
    release();
  };
}

/** useStream("agent", (s) => ...) — the latest callback is always used. */
export function useStream<K extends StreamEventName>(name: K, cb: (data: StreamEvents[K]) => void): void {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => onStream(name, (d) => ref.current(d)), [name]);
}

export function useStreamStatus(): StreamStatus {
  useEffect(retain, []);
  return useSyncExternalStore(
    (l) => {
      statusListeners.add(l);
      return () => statusListeners.delete(l);
    },
    () => status,
  );
}

/** The audit feed, ascending by id, at most 300 rows; loads history on first use and stays live. */
export function useFeed(): FeedEntry[] {
  useEffect(() => {
    const release = retain();
    void backfill();
    return release;
  }, []);
  return useSyncExternalStore(
    (l) => {
      feedListeners.add(l);
      return () => feedListeners.delete(l);
    },
    () => feed,
  );
}
