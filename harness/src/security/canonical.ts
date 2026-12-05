import { createHash } from "node:crypto";

const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]))
      : v;

/** JSON with keys sorted at every depth, so equal values hash equally whatever their key order. */
export function stableJson(v: unknown): string {
  return JSON.stringify(sorted(v)) ?? "null";
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
