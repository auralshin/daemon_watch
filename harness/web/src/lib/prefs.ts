// Per-viewer display preferences: theme, PnL colours, table density. Stored in localStorage when allowed.
import { useSyncExternalStore } from "react";

export type Prefs = { theme: "dark" | "light"; pnl: "default" | "red-up" | "cb"; density: "dense" | "comfortable" };
const KEY = "mandate.prefs";
const DEFAULTS: Prefs = { theme: "dark", pnl: "default", density: "dense" };

function load(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Prefs>;
    return {
      theme: raw.theme === "light" ? "light" : "dark",
      pnl: raw.pnl === "red-up" || raw.pnl === "cb" ? raw.pnl : "default",
      density: raw.density === "comfortable" ? "comfortable" : "dense",
    };
  } catch {
    return DEFAULTS;
  }
}

let prefs = load();
const listeners = new Set<() => void>();

export function applyPrefs(p: Prefs = prefs) {
  const el = document.documentElement;
  el.dataset.theme = p.theme;
  if (p.pnl === "default") delete el.dataset.pnl;
  else el.dataset.pnl = p.pnl;
  el.dataset.density = p.density;
}

export function setPrefs(patch: Partial<Prefs>) {
  prefs = { ...prefs, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // storage blocked: the choice lasts for this page only
  }
  applyPrefs();
  for (const l of listeners) l();
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => prefs,
  );
}
