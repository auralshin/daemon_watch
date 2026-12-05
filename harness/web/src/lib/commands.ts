// Command palette registry (⌘K). Screens add their own commands while mounted.
import { useEffect, useRef, useSyncExternalStore } from "react";

export type Command = {
  id: string;
  title: string;
  group?: string;
  keywords?: string;
  /** Shortcut hint shown on the right, e.g. "1" or "⇧P hold". */
  hint?: string;
  /**
   * Free-text commands ("buy 0.5 ETH"): return a title when the query matches, else null.
   * Matching commands are listed first and `run` receives the query.
   */
  match?: (query: string) => string | null;
  run: (query: string) => void;
};

let commands: Command[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function registerCommands(list: Command[]): () => void {
  commands = [...commands.filter((c) => !list.some((n) => n.id === c.id)), ...list];
  emit();
  return () => {
    commands = commands.filter((c) => !list.includes(c));
    emit();
  };
}

export function useCommands(): Command[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => commands,
  );
}

/** Registers commands while the component is mounted; the latest run functions are always used. */
export function useRegisterCommands(list: Command[]): void {
  const ref = useRef(list);
  ref.current = list;
  // Re-register when a title changes too (e.g. "Pause agent" → "Resume agent").
  const key = list.map((c) => `${c.id}:${c.title}:${c.hint ?? ""}:${c.group ?? ""}`).join("|");
  useEffect(
    () =>
      registerCommands(
        ref.current.map((c) => ({ ...c, run: (q: string) => ref.current.find((x) => x.id === c.id)?.run(q), match: c.match && ((q: string) => ref.current.find((x) => x.id === c.id)?.match?.(q) ?? null) })),
      ),
    [key],
  );
}

/** Ranks commands for a query: free-text matches first, then title/keyword substring matches. */
export function searchCommands(all: Command[], query: string): { cmd: Command; title: string }[] {
  const q = query.trim().toLowerCase();
  const dynamic = q ? all.flatMap((c) => {
    const t = c.match?.(query.trim());
    return t ? [{ cmd: c, title: t }] : [];
  }) : [];
  const words = q.split(/\s+/).filter(Boolean);
  const plain = all
    .filter((c) => !c.match || !q)
    .filter((c) => words.every((w) => `${c.title} ${c.keywords ?? ""} ${c.group ?? ""}`.toLowerCase().includes(w)))
    .map((c) => ({ cmd: c, title: c.title }));
  return [...dynamic, ...plain].slice(0, 40);
}
