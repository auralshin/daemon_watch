// Saved sessions exist only on a server started with a home directory; GET /api/sessions answers 404 without one.
export type SessionsState = "unknown" | "available" | "failing" | "missing";

/** The state after one answer from GET /api/sessions. `status` is a failure's HTTP status, absent when the request never got one. */
export function sessionsAfter(prev: SessionsState, r: "ok" | { status?: number }): SessionsState {
  if (prev === "missing") return prev;
  if (r === "ok") return "available";
  if (r.status === 404) return "missing";
  return prev === "available" ? prev : "failing";
}

/** No tab until the server has answered, so it never shows and then vanishes. */
export const sessionsTab = (s: SessionsState): boolean => s === "available" || s === "failing";

/** One request at load, then only while the tab is open; never again after a 404. */
export const sessionsPoll = (s: SessionsState, open: boolean): boolean => s === "unknown" || (open && s !== "missing");
