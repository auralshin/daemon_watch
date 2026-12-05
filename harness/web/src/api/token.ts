// The admin token is typed at runtime and kept in sessionStorage (cleared when the tab closes).
// Never a VITE_* variable: Vite inlines those into the public bundle.
import { useSyncExternalStore } from "react";

const KEY = "mandate.admin";
let memory: string | null = null;
const listeners = new Set<() => void>();

function read(): string | null {
  try {
    return sessionStorage.getItem(KEY) ?? memory;
  } catch {
    return memory;
  }
}
let current = read();

export const getAdminToken = (): string | null => current;

export function setAdminToken(token: string | null) {
  const t = token?.trim() || null;
  memory = t;
  try {
    if (t) sessionStorage.setItem(KEY, t);
    else sessionStorage.removeItem(KEY);
  } catch {
    // storage blocked: the in-memory copy still works for this page
  }
  current = t;
  for (const l of listeners) l();
}

export const clearAdminToken = () => setAdminToken(null);

export function useAdminToken(): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getAdminToken,
  );
}
