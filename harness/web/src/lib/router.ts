// Hash router (#/terminal?market=ETH): no server fallback needed, no library.
import { startTransition, useSyncExternalStore } from "react";

export const SCREENS = [
  { id: "terminal", label: "Terminal", key: "1" },
  { id: "portfolio", label: "Portfolio", key: "2" },
  { id: "agent", label: "Agent", key: "3" },
  { id: "lab", label: "Lab", key: "4" },
  { id: "mandate", label: "Mandate", key: "5" },
  { id: "audit", label: "Audit", key: "6" },
] as const;
export type ScreenId = (typeof SCREENS)[number]["id"];
export type Route = { screen: ScreenId; params: URLSearchParams };

const isScreen = (s: string): s is ScreenId => SCREENS.some((x) => x.id === s);

export function parseHash(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  return { screen: isScreen(path) ? path : "terminal", params: new URLSearchParams(query) };
}

let current = parseHash(location.hash);
const listeners = new Set<() => void>();
addEventListener("hashchange", () => {
  const next = parseHash(location.hash);
  startTransition(() => {
    current = next;
    for (const l of listeners) l();
  });
});

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

/** navigate("terminal", { market: "BTC" }) → #/terminal?market=BTC */
export function navigate(screen: ScreenId, params?: Record<string, string>) {
  const q = params ? new URLSearchParams(params).toString() : "";
  location.hash = `#/${screen}${q ? `?${q}` : ""}`;
}
