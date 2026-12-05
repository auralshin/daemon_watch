// Keyboard shortcuts. Keys typed into fields, or pressed while a dialog is open, are never shortcuts.
import { useEffect, useRef } from "react";

export function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}
export const dialogOpen = (): boolean => !!document.querySelector("dialog[open]");
/** Auto-repeat of a held Enter or Space reaching a button, e.g. one a dialog just focused; it must not click it. */
export const isRepeatActivation = (e: Pick<KeyboardEvent, "repeat" | "key" | "target">): boolean => e.repeat && (e.key === "Enter" || e.key === " ") && !isTypingTarget(e.target);

/** "mod+k" matches ⌘K on macOS and Ctrl+K elsewhere; "shift+?" and "?" both match "?". */
export function matches(e: KeyboardEvent, combo: string): boolean {
  const parts = combo.toLowerCase().split("+");
  const key = parts.pop()!;
  const mod = parts.includes("mod");
  if (mod !== (e.metaKey || e.ctrlKey)) return false;
  if (parts.includes("alt") !== e.altKey) return false;
  if (parts.includes("shift") && !e.shiftKey) return false;
  const k = e.key.toLowerCase();
  return k === key || (key === "esc" && k === "escape");
}

export type HotkeyOptions = {
  /** Also fire while focus is in an input (e.g. Enter in the ticket). Default false. */
  inInputs?: boolean;
  /** Also fire while a dialog is open. Default false. */
  inDialogs?: boolean;
  enabled?: boolean;
};

/** useHotkeys({ b: () => setSide("buy"), "mod+enter": execute }) */
export function useHotkeys(map: Record<string, (e: KeyboardEvent) => void>, opts: HotkeyOptions = {}): void {
  const ref = useRef(map);
  ref.current = map;
  const { inInputs = false, inDialogs = false, enabled = true } = opts;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      if (!inInputs && isTypingTarget(e.target)) return;
      if (!inDialogs && dialogOpen()) return;
      for (const [combo, fn] of Object.entries(ref.current)) {
        if (matches(e, combo)) {
          e.preventDefault();
          fn(e);
          return;
        }
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [inInputs, inDialogs, enabled]);
}

/** Fires once a key combo is held for `ms` (nothing destructive fires on a single press). */
export function useHoldKey(combo: string, ms: number, onHold: () => void): void {
  const ref = useRef(onHold);
  ref.current = onHold;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const down = (e: KeyboardEvent) => {
      if (e.repeat || timer || isTypingTarget(e.target) || dialogOpen() || !matches(e, combo)) return;
      timer = setTimeout(() => ref.current(), ms);
    };
    const up = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    addEventListener("blur", up);
    return () => {
      up();
      removeEventListener("keydown", down);
      removeEventListener("keyup", up);
      removeEventListener("blur", up);
    };
  }, [combo, ms]);
}
