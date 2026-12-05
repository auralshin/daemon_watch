// Earlier turns of a conversation, replayed as marked context: the operator's messages and the agent's final
// answers only. The type has no room for tool output, and text is cleaned again here because the JSONL can be edited.
import { scrubMarker } from "../security/markers.ts";
import { safeText } from "../security/secrets.ts";

export type HistoryTurn = { role: "user" | "assistant"; text: string };

const MAX_TURNS = 20;
const TURN_CHARS = 2_000;
const TOTAL_CHARS = 12_000;

/** Newest turns win the budget; returned oldest first. */
export function renderHistory(marker: string, turns: readonly HistoryTurn[]): string {
  const out: string[] = [];
  let size = 0;
  for (const t of turns.slice(-MAX_TURNS).reverse()) {
    if ((t.role !== "user" && t.role !== "assistant") || typeof t.text !== "string") continue;
    const block = `[history:${marker} role=${t.role === "user" ? "operator" : "agent"}]\n${scrubMarker(marker, safeText(t.text, TURN_CHARS))}\n[/history:${marker}]`;
    if (size + block.length > TOTAL_CHARS) break;
    out.unshift(block);
    size += block.length + 1;
  }
  return out.join("\n");
}
