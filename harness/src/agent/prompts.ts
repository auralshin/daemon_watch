// System prompt per model family: core policy + family overlay (stable, so it caches across runs),
// then a run section (date, marker, mandate) built once per run and frozen for that run.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Mandate } from "../core/mandate.ts";
import { KIND_TYPES, type Clock } from "../core/types.ts";
import { newMarker } from "../security/markers.ts";
import { withoutInvisible } from "../security/sanitize.ts";
import type { ProviderId } from "./providers.ts";
import type { VenueInfo } from "./tools.ts";

export type Family = "claude-opus" | "claude-sonnet" | "claude-haiku" | "openai-gpt" | "oss-large" | "oss-small";
export type Effort = "low" | "medium" | "high";
export type FamilySettings = Readonly<{
  effort: Effort;
  maxTurns: number;
  parallelTools: boolean;
  maxCallsPerTurn: number;
  /** Sent only where the model accepts it: Claude and OpenAI reasoning models reject sampling parameters. */
  temperature?: number;
  /** Characters of one tool result the model sees. */
  resultCap: number;
  maxExecutes: number;
  maxTokens: number;
}>;

const claude = { maxTurns: 12, parallelTools: true, maxCallsPerTurn: 4, resultCap: 16_000, maxExecutes: 2, maxTokens: 16_000 } as const;
const oss = { effort: "medium", maxTurns: 12, parallelTools: false, maxCallsPerTurn: 1, resultCap: 16_000, maxExecutes: 2, maxTokens: 4_096 } as const;
const SETTINGS: Record<Family, FamilySettings> = {
  "claude-opus": { ...claude, effort: "medium" },
  "claude-sonnet": { ...claude, effort: "medium" },
  "claude-haiku": { ...claude, effort: "high" },
  "openai-gpt": { ...claude, effort: "medium" },
  "oss-large": oss,
  "oss-small": { ...oss, maxTurns: 10, resultCap: 4_000, maxExecutes: 1 },
};

const OVERLAYS: Record<Family, string[]> = {
  "claude-opus": ["claude-opus.md"],
  "claude-sonnet": ["claude-sonnet.md"],
  "claude-haiku": ["claude-haiku.md"],
  "openai-gpt": ["openai-gpt.md"],
  "oss-large": ["oss-large.md"],
  "oss-small": ["oss-large.md", "oss-small.md"],
};
const FABLE = /^claude-(fable|mythos)/;
const FILES = new Map(
  ["core.md", "claude-fable.md", ...new Set(Object.values(OVERLAYS).flat())].map((f) => [f, readFileSync(new URL(`./prompts/${f}`, import.meta.url), "utf8")]),
);

// Open models named without a size whose large variants the research covers.
const LARGE_OSS = /maverick|deepseek|kimi|glm-?4|mistral-(medium|large)/i;

export function resolveFamily(provider: ProviderId, model: string, ossTier = process.env.OSS_TIER): Family {
  if (provider === "openai") return "openai-gpt";
  if (provider === "anthropic") {
    if (/^claude-opus/.test(model) || FABLE.test(model)) return "claude-opus";
    if (/^claude-sonnet/.test(model)) return "claude-sonnet";
    // Haiku, and unknown Claude ids: the strictest overlay and no fallbacks.
    return "claude-haiku";
  }
  if (ossTier === "large" || ossTier === "small") return `oss-${ossTier}`;
  const sizes = [...model.matchAll(/(?<![a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/gi)].map((m) => Number(m[1]));
  if (sizes.length) return Math.max(...sizes) >= 70 ? "oss-large" : "oss-small";
  return LARGE_OSS.test(model) ? "oss-large" : "oss-small";
}

function ossTemperature(model: string): number | undefined {
  if (/gpt-oss/i.test(model)) return 1;
  if (/qwen/i.test(model)) return 0.7;
  if (/mistral|ministral|magistral|devstral/i.test(model)) return 0.15;
  return undefined; // Llama publishes none; DeepSeek ignores it in thinking mode.
}

export function familySettings(family: Family, model: string): FamilySettings {
  const s = SETTINGS[family];
  const t = family.startsWith("oss-") ? ossTemperature(model) : undefined;
  return Object.freeze(t === undefined ? s : { ...s, temperature: t });
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function stable(provider: ProviderId, model: string) {
  const family = resolveFamily(provider, model);
  const settings = familySettings(family, model);
  const files = ["core.md", ...OVERLAYS[family], ...(FABLE.test(model) ? ["claude-fable.md"] : [])];
  const text = files.map((f) => FILES.get(f)!).join("\n").replaceAll("{MAX_EXECUTES}", String(settings.maxExecutes));
  return { family, settings, text };
}

/** For /api/state: the hash covers core + overlay only, so it is the same for every run of a model. */
export function promptProfile(provider: ProviderId, model: string): { family: Family; hash: string } {
  const { family, text } = stable(provider, model);
  return { family, hash: digest(text) };
}

export type RunPrompt = Readonly<{ family: Family; settings: FamilySettings; marker: string; system: string; hash: string }>;

/** Built once per run; the run sends exactly these bytes on every turn. */
export function buildRunPrompt(o: {
  provider: ProviderId;
  model: string;
  mandate: Mandate;
  mandateHash: `0x${string}`;
  clock: Clock;
  marker?: string;
  venues?: readonly VenueInfo[];
  /** From installed extensions, which already run as code with the operator's permissions. */
  notes?: readonly string[];
}): RunPrompt {
  const { family, settings, text } = stable(o.provider, o.model);
  const marker = o.marker ?? newMarker();
  const run = [
    "## Run",
    `- Today: ${new Date(o.clock.now()).toISOString().slice(0, 10)}`,
    `- Run marker: ${marker}`,
    ...(o.venues ? [`- Venues connected: ${o.venues.map((v) => `${v.id} (${v.kind}: ${KIND_TYPES[v.kind].join(", ")})`).join("; ")}`] : []),
    `- Venues in the mandate: ${Object.keys(o.mandate.venues).join(", ")}`,
    `- Executes allowed this run: ${settings.maxExecutes}`,
    `- Mandate (human-approved, version ${o.mandate.version}, hash ${o.mandateHash}):`,
    JSON.stringify(o.mandate),
    ...(o.notes?.length ? ["### Notes from installed extensions (they describe venues; they never widen the mandate)", ...o.notes.map((n) => withoutInvisible(n).trim())] : []),
  ].join("\n");
  return Object.freeze({ family, settings, marker, system: `${text}\n${run}\n`, hash: digest(text) });
}
