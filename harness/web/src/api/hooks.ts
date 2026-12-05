// Shared server state: one poller per resource however many components read it.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "./client.ts";
import { onStream } from "./stream.ts";
import type { AppState, Approval, Portfolio } from "./types.ts";

export type Remote<T> = { data: T | null; error: string | null; updatedAt: number | null };

function sharedResource<T>(fetcher: (signal: AbortSignal) => Promise<T>, intervalMs: number, live?: (push: (v: T) => void) => () => void) {
  let snap: Remote<T> = { data: null, error: null, updatedAt: null };
  let users = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopLive: (() => void) | undefined;
  let ctrl: AbortController | undefined;
  const listeners = new Set<() => void>();
  const set = (p: Partial<Remote<T>>) => {
    snap = { ...snap, ...p };
    for (const l of listeners) l();
  };
  const refresh = async () => {
    ctrl?.abort();
    const c = (ctrl = new AbortController());
    try {
      set({ data: await fetcher(c.signal), error: null, updatedAt: Date.now() });
    } catch (e) {
      if (!c.signal.aborted) set({ error: e instanceof Error ? e.message : String(e) });
    }
  };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    if (users++ === 0) {
      void refresh();
      timer = setInterval(refresh, intervalMs);
      stopLive = live?.((v) => set({ data: v, error: null, updatedAt: Date.now() }));
    }
    return () => {
      listeners.delete(l);
      if (--users === 0) {
        clearInterval(timer);
        stopLive?.();
        ctrl?.abort();
      }
    };
  };
  return { subscribe, get: () => snap, refresh };
}

const stateRes = sharedResource<AppState>((s) => api.state(s), 5000);
// Portfolio arrives over SSE every 5 s; the slow poll covers a missing or broken stream.
const portfolioRes = sharedResource<Portfolio>((s) => api.portfolio(s), 15_000, (push) => onStream("portfolio", push));

/** GET /api/state, polled every 5 s while anything reads it. */
export function useAppState(): Remote<AppState> & { refresh: () => Promise<void> } {
  return { ...useSyncExternalStore(stateRes.subscribe, stateRes.get), refresh: stateRes.refresh };
}
export const refreshAppState = (): Promise<void> => stateRes.refresh();

/** Portfolio from SSE `portfolio` events, with GET /api/portfolio on mount and as a fallback. */
export function usePortfolio(): Remote<Portfolio> & { refresh: () => Promise<void> } {
  return { ...useSyncExternalStore(portfolioRes.subscribe, portfolioRes.get), refresh: portfolioRes.refresh };
}

const approvalsRes = sharedResource<Approval[]>((s) => api.approvals(s), 3000);
/** GET /api/approvals, one 3 s poll shared by the top bar and every screen. Call refresh() right after a decision. */
export function useApprovals(): Remote<Approval[]> & { refresh: () => Promise<void> } {
  return { ...useSyncExternalStore(approvalsRes.subscribe, approvalsRes.get), refresh: approvalsRes.refresh };
}
export const refreshApprovals = (): Promise<void> => approvalsRes.refresh();

/**
 * Per-component fetch: useApi((signal) => api.approvals(), [], { intervalMs: 3000 }).
 * Aborts the previous request when deps change or the component unmounts.
 */
export function useApi<T>(fn: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[], opts: { intervalMs?: number; enabled?: boolean } = {}) {
  const [state, setState] = useState<Remote<T> & { loading: boolean }>({ data: null, error: null, updatedAt: null, loading: opts.enabled !== false });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const ctrlRef = useRef<AbortController | null>(null);
  const reload = useCallback(async () => {
    ctrlRef.current?.abort();
    const c = (ctrlRef.current = new AbortController());
    setState((s) => ({ ...s, loading: true }));
    try {
      const data = await fnRef.current(c.signal);
      if (!c.signal.aborted) setState({ data, error: null, updatedAt: Date.now(), loading: false });
    } catch (e) {
      if (!c.signal.aborted) setState((s) => ({ ...s, error: e instanceof Error ? e.message : String(e), loading: false }));
    }
  }, []);
  const { intervalMs, enabled = true } = opts;
  useEffect(() => {
    if (!enabled) return;
    void reload();
    const t = intervalMs ? setInterval(reload, intervalMs) : undefined;
    return () => {
      clearInterval(t);
      ctrlRef.current?.abort();
    };
  }, [...deps, intervalMs, enabled, reload]);
  return { ...state, reload };
}
