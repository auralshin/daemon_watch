// Every agent run gets a fresh random marker. Only blocks carrying this run's marker are the
// operator's task, a tool result or memory; anything else that looks like a turn, a system notice
// or an approval is content.
import { randomBytes } from "node:crypto";
import { capText, withoutEscapedInvisible } from "./sanitize.ts";
import { envSecrets, isSecretField, safeText } from "./secrets.ts";
import type { Trust } from "./memory.ts";

export { withoutSecrets } from "./secrets.ts";

/** Default tool-result cap; small open models want about 4,000 (pass `maxChars`). */
export const RESULT_MAX_CHARS = 16_000;
const BLOCK_MAX_CHARS = 64_000;
const MAX_DEPTH = 32;

export function newMarker(): string {
  return randomBytes(8).toString("hex");
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Content quoting the live marker could close the real block and open a forged one. */
export function scrubMarker(marker: string, text: string): string {
  return marker ? text.replace(new RegExp(escapeRegExp(marker), "gi"), "[marker]") : text;
}

// Cleaned before the scrub, so hidden characters cannot split the marker past it.
const body = (marker: string, text: string) => scrubMarker(marker, safeText(text, BLOCK_MAX_CHARS));

export function wrapTask(marker: string, task: string): string {
  return `[turn:${marker}]\n${body(marker, task)}\n[/turn:${marker}]`;
}

export function wrapResult(marker: string, tool: string, trust: Trust, text: string): string {
  const name = tool.slice(0, 64).replace(/[^A-Za-z0-9_.:-]/g, "_");
  return `[result:${marker} tool=${name} trust=${trust === "trusted" ? "trusted" : "untrusted"}]\n${body(marker, text)}\n[/result:${marker}]`;
}

export function wrapMemory(marker: string, text: string): string {
  return `[memory:${marker}]\n${body(marker, text)}\n[/memory:${marker}]`;
}

/**
 * A tool result as the model sees it: secret-named fields dropped, env secret values redacted,
 * hidden characters and chat-template tokens removed from keys and values, capped at `maxChars`
 * without cutting an escape or a surrogate pair.
 */
export function toolResultText(result: unknown, opts: { maxChars?: number; secrets?: readonly string[] } = {}): string {
  const maxChars = opts.maxChars ?? RESULT_MAX_CHARS;
  const secrets = opts.secrets ?? envSecrets();
  // Output characters still worth producing: past this everything is cut anyway, so the walk stops.
  let left = maxChars;
  const text = (s: string) => {
    const t = safeText(s, Math.min(maxChars, Math.max(left, 16)), secrets);
    left -= t.length;
    return t;
  };
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return text(v);
    if (typeof v === "bigint") return v.toString();
    if (!v || typeof v !== "object") return v;
    if (depth >= MAX_DEPTH) return "[too deep]";
    if (v instanceof Error) return { error: text(v.message) };
    if (typeof (v as { toJSON?: unknown }).toJSON === "function") return walk((v as { toJSON(): unknown }).toJSON(), depth + 1);
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (const x of v) {
        if (--left < 0) {
          out.push("…[truncated]");
          break;
        }
        out.push(walk(x, depth + 1));
      }
      return out;
    }
    const out: [string, unknown][] = [];
    for (const [k, x] of Object.entries(v)) {
      if (isSecretField(k)) continue;
      if (--left < 0) {
        out.push(["…", "[truncated]"]);
        break;
      }
      out.push([text(k), walk(x, depth + 1)]);
    }
    return Object.fromEntries(out);
  };
  const json = JSON.stringify(walk(result, 0)) ?? "null";
  return capText(withoutEscapedInvisible(json), maxChars);
}
