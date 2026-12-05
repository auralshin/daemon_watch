// Live preview of the ticket through POST /api/ticket/preview: 300 ms debounce, in-flight request aborted on edit.
// Keyed on the serialized action only, so socket-driven re-renders never re-arm it (critique C22: preview weight).
import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../../api/client.ts";
import type { Action, PipelineResult } from "../../api/types.ts";
import { actionKey } from "./ticket.ts";

export type PreviewState = {
  /** The ticket being previewed (or last previewed). */
  key: string;
  loading: boolean;
  result: PipelineResult | null;
  /** The ticket `result` belongs to; execute is allowed only when it equals the current key. */
  resultKey: string;
  error: string | null;
  at: number | null;
};

const IDLE: PreviewState = { key: "", loading: false, result: null, resultKey: "", error: null, at: null };

function message(e: unknown): string {
  if (e instanceof ApiError && e.status === 429) return "Preview rate limit reached. Edit the ticket or press Enter to retry in a moment.";
  if (e instanceof ApiError && e.status >= 500) return `Harness unavailable (${e.status}).`;
  return e instanceof Error ? e.message : String(e);
}

export function usePreview(action: Action | null) {
  const key = actionKey(action);
  const [s, setS] = useState<PreviewState>(IDLE);
  const [nonce, setNonce] = useState(0);
  const immediate = useRef(false);
  useEffect(() => {
    if (!key) {
      setS(IDLE);
      return;
    }
    const ctrl = new AbortController();
    setS((p) => ({ ...p, key, loading: true, error: null }));
    const delay = immediate.current ? 0 : 300;
    immediate.current = false;
    const t = setTimeout(() => {
      api.ticketPreview(JSON.parse(key) as Action, ctrl.signal).then(
        (result) => setS({ key, loading: false, result, resultKey: key, error: null, at: Date.now() }),
        (e: unknown) => {
          if (!ctrl.signal.aborted) setS({ key, loading: false, result: null, resultKey: "", error: message(e), at: Date.now() });
        },
      );
    }, delay);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [key, nonce]);
  return {
    ...s,
    /** Preview now, skipping the debounce (Enter). */
    now: () => {
      immediate.current = true;
      setNonce((n) => n + 1);
    },
    /** Drop the result (after an execute) and preview again, so Execute needs a fresh pass. */
    invalidate: () => {
      setS((p) => ({ ...p, result: null, resultKey: "" }));
      setNonce((n) => n + 1);
    },
  };
}
export type Preview = ReturnType<typeof usePreview>;
