// A tool's name, description and schema are prompt text. A definition that changes after review
// (a rug pull) or a second tool under a pinned name (shadowing) must be re-pinned by a person.
import { sha256, stableJson } from "./canonical.ts";

export type ToolDefinition = { name: string; description?: string; inputSchema?: unknown };
/** Tool name to definition hash. */
export type ToolPins = Record<string, string>;
export type PinDrift = { name: string; change: "added" | "removed" | "changed" | "duplicate" };

/** Over the raw definition as given, never a cleaned copy, so a hidden character is a change too. */
export function toolHash(t: ToolDefinition): string {
  return sha256(stableJson({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema ?? null }));
}

export function pinTools(tools: readonly ToolDefinition[]): ToolPins {
  return Object.fromEntries(tools.map((t) => [t.name, toolHash(t)]));
}

/** One hash for the whole list, to publish next to the mandate. Duplicates count, unlike in `pinTools`. */
export function toolsHash(tools: readonly ToolDefinition[]): string {
  return sha256(stableJson(tools.map((t) => `${toolHash(t)}:${t.name}`).sort()));
}

/** Empty means the live tools are exactly the pinned ones. Anything else: drop the drifted tools and ask for a re-pin. */
export function checkPins(current: readonly ToolDefinition[], pinned: ToolPins): PinDrift[] {
  const drift: PinDrift[] = [];
  const seen = new Set<string>();
  for (const t of current) {
    if (seen.has(t.name)) {
      drift.push({ name: t.name, change: "duplicate" });
      continue;
    }
    seen.add(t.name);
    if (!Object.hasOwn(pinned, t.name)) drift.push({ name: t.name, change: "added" });
    else if (pinned[t.name] !== toolHash(t)) drift.push({ name: t.name, change: "changed" });
  }
  for (const name of Object.keys(pinned)) if (!seen.has(name)) drift.push({ name, change: "removed" });
  return drift;
}
