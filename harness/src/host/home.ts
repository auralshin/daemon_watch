// ~/.mandate (or MANDATE_HOME): config.json is readable, auth.json holds every secret and is always 0600.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { VENUE_ID } from "../core/types.ts";
import { NotifyConfigSchema } from "../notify/notify.ts";
import { TriggerSchema, WatchBudgetSchema } from "../watch/watch.ts";

export const PROVIDERS = ["anthropic", "openai", "oss"] as const;
export type ProviderName = (typeof PROVIDERS)[number];
export const DEFAULT_MODEL: Record<ProviderName, string> = { anthropic: "claude-sonnet-5-5", openai: "gpt-6.2-astra", oss: "" };

export type Paths = ReturnType<typeof paths>;
export const homeDir = (env: NodeJS.ProcessEnv = process.env) => env.MANDATE_HOME || join(homedir(), ".mandate");
export function paths(home = homeDir()) {
  return {
    home,
    config: join(home, "config.json"),
    auth: join(home, "auth.json"),
    mandate: join(home, "mandate.json"),
    memory: join(home, "memory.json"),
    extensions: join(home, "extensions"),
    packages: join(home, "packages"),
    sessions: join(home, "sessions"),
    data: join(home, "data"),
  };
}

/** Chains that hold no real funds (local forks and public testnets); any other chain needs "allowMainnet": true. */
export const TEST_CHAINS: ReadonlySet<number> = new Set([31337, 1337, 11155111, 17000, 560048, 84532, 421614, 11155420, 80002]);

/** The first enabled venue set to trade on mainnet. Only Hyperliquid honours mode "paper"; a plugin's schema may drop it. */
export function mainnetVenue(enabled: readonly string[], settings: Readonly<Record<string, unknown>>): string | undefined {
  return enabled.find((id) => {
    const s = Object(Object.hasOwn(settings, id) ? settings[id] : undefined) as { network?: unknown; mode?: unknown };
    return s.network === "mainnet" && !(id === "hyperliquid" && s.mode === "paper");
  });
}

/** Turnover, NAV samples and approvals for one environment and account: a paper NAV peak must never read as a live drawdown. */
export const stateDir = (data: string, env: string, account?: string) => join(data, "state", `${env}-${(account ?? "none").toLowerCase()}`);

/** auth.json holds every secret: each start says so when other users can read it. */
export function authModeWarning(p: Paths): string | undefined {
  try {
    return statSync(p.auth).mode & 0o077 ? `${p.auth} is readable by other users; run chmod 600 ${p.auth}` : undefined;
  } catch {
    return undefined;
  }
}

export function ensureHome(p: Paths): void {
  for (const d of [p.home, p.extensions, p.packages, p.sessions, p.data]) mkdirSync(d, { recursive: true, mode: 0o700 });
}

const venueId = z.string().regex(VENUE_ID);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const ConfigSchema = z.object({
  provider: z.enum(PROVIDERS).default("anthropic"),
  model: z.string().max(100).default(DEFAULT_MODEL.anthropic),
  env: z.enum(["paper", "fork", "live"]).default("paper"),
  /** Live trading on mainnet (Hyperliquid mainnet, EVM chain 1) is refused unless this is true. */
  allowMainnet: z.boolean().default(false),
  dryRun: z.boolean().default(false),
  /** Venue ids to start. Field names match what createTradingSession reads from the same file. */
  enabled: z.array(venueId).default(["hyperliquid"]),
  /** Non-secret settings per venue id, parsed by each plugin's own schema. */
  venues: z.record(venueId, z.unknown()).default({}),
  evm: z.object({ rpcUrl: z.url(), deployment: z.string().min(1), executeVia: z.enum(["agent-account", "direct"]).default("agent-account") }).optional(),
  /** Who must have signed mandate.sig.json; default the deployment's owner, else the auth.json evm ownerKey. */
  owner: address.optional(),
  /** Refuse to start without a valid owner signature. Default: true in live, false in paper and fork. */
  requireSigned: z.boolean().optional(),
  watch: z.object({ triggers: z.array(TriggerSchema).min(1), budget: WatchBudgetSchema, intervalMs: z.number().int().min(5_000).optional() }).optional(),
  notify: NotifyConfigSchema.optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

const secret = z.string().min(1).max(4096);
export const AuthSchema = z.object({
  providers: z.partialRecord(z.enum(PROVIDERS), z.object({ apiKey: secret.optional(), baseUrl: z.url().optional() })).default({}),
  venues: z.record(venueId, z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), secret)).default({}),
  evm: z.object({ sessionKey: secret.optional(), ownerKey: secret.optional(), mainnetRpcUrl: secret.optional() }).default({}),
  notify: z.object({ webhookSecret: secret.optional(), telegramBotToken: secret.optional(), slackWebhookUrl: secret.optional(), linkSecret: secret.optional() }).default({}),
});
export type Auth = z.infer<typeof AuthSchema>;

function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // V8's message quotes the text near the error, which in auth.json is part of a key.
    throw new Error(`${file} is not valid JSON`);
  }
}
function parse<T extends z.ZodType>(schema: T, file: string): z.infer<T> {
  const r = schema.safeParse(readJson(file) ?? {});
  if (!r.success) throw new Error(`${file}: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}`);
  return r.data;
}

export const readConfig = (p: Paths): Config => parse(ConfigSchema, p.config);
export const readAuth = (p: Paths): Auth => parse(AuthSchema, p.auth);

export function writeConfig(p: Paths, c: Config): void {
  mkdirSync(p.home, { recursive: true, mode: 0o700 });
  writeFileSync(p.config, `${JSON.stringify(c, null, 2)}\n`);
}

/** Atomic and 0600 even when an older auth.json was wider: the new file replaces it by rename. */
export function writeAuth(p: Paths, a: Auth): void {
  const r = AuthSchema.safeParse(a);
  // Issue paths only: a message must never carry a secret value.
  if (!r.success) throw new Error(`not saved: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  mkdirSync(p.home, { recursive: true, mode: 0o700 });
  const tmp = `${p.auth}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(a, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p.auth);
}

// ---------- keys: flag > auth.json > environment ----------
export type KeySource = "flag" | "auth.json" | "env";
export type Resolved = { value: string; source: KeySource } | undefined;
export const PROVIDER_ENV: Record<ProviderName, { apiKey: string; baseUrl?: string; models: string }> = {
  anthropic: { apiKey: "ANTHROPIC_API_KEY", models: "ANTHROPIC_MODELS" },
  openai: { apiKey: "OPENAI_API_KEY", baseUrl: "OPENAI_BASE_URL", models: "OPENAI_MODELS" },
  oss: { apiKey: "OSS_API_KEY", baseUrl: "OSS_BASE_URL", models: "OSS_MODELS" },
};

export function pick(flag: string | undefined, stored: string | undefined, env: string | undefined): Resolved {
  if (flag) return { value: flag, source: "flag" };
  if (stored) return { value: stored, source: "auth.json" };
  if (env) return { value: env, source: "env" };
  return undefined;
}

export function resolveProvider(provider: ProviderName, auth: Auth, env: NodeJS.ProcessEnv, flags: { apiKey?: string; baseUrl?: string } = {}) {
  const names = PROVIDER_ENV[provider];
  const stored = auth.providers[provider];
  return {
    apiKey: pick(flags.apiKey, stored?.apiKey, env[names.apiKey]),
    baseUrl: names.baseUrl ? pick(flags.baseUrl, stored?.baseUrl, env[names.baseUrl]) : undefined,
  };
}

/** The agent's provider drivers read process.env, so the resolved key and the chosen model go there before a session opens. */
export function applyProvider(provider: ProviderName, model: string, r: ReturnType<typeof resolveProvider>, env: NodeJS.ProcessEnv = process.env): void {
  const names = PROVIDER_ENV[provider];
  if (r.apiKey) env[names.apiKey] = r.apiKey.value;
  if (names.baseUrl && r.baseUrl) env[names.baseUrl] = r.baseUrl.value;
  const listed = (env[names.models] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (model && !listed.includes(model)) env[names.models] = [model, ...listed].join(",");
}

/** For display: never more than the first 3 and last 2 characters. */
export const mask = (v: string) => (v.length < 12 ? "•".repeat(Math.max(4, v.length)) : `${v.slice(0, 3)}…${v.slice(-2)}`);
