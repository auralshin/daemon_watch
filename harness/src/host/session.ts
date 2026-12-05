// createTradingSession: a trading agent over the home directory (mandate, config, keys, extensions, sessions),
// wired from the same registry, pipeline, memory and approval store the CLI and server use.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { MANDATE_VERSION_FILE, loadSignedMandate, type Mandate } from "../core/mandate.ts";
import { createPipeline } from "../core/pipeline.ts";
import { createPortfolio } from "../core/portfolio.ts";
import { BUILTIN_VENUES } from "../venues/registry.ts";
import { wallClock, type Clock, type Portfolio } from "../core/types.ts";
import { ApprovalStore } from "../security/approvals.ts";
import { MemoryStore, catalogueFromMandate } from "../security/memory.ts";
import { registerSecrets } from "../security/secrets.ts";
import { hyperliquidPlugin } from "../venues/hyperliquid/plugin.ts";
import { PROVIDER_ENV, TEST_CHAINS, mainnetVenue, stateDir } from "./home.ts";
import { policyVersionOf, startVenues } from "./host.ts";
import { openSession, providers, type ProviderId, type SessionFactory } from "../agent/providers.ts";
import { tradingSession, type TradingSession } from "../agent/session.ts";
import { sessionStore, type SessionInfo } from "../agent/store.ts";
import type { VenueInfo } from "../agent/tools.ts";
import { BUILTIN_SECRET_ALIASES, loadHomeExtensions, secretSource } from "../sdk/loader.ts";
import type { VenueContext } from "../sdk/types.ts";

export type { TradingSession, SessionEvents } from "../agent/session.ts";
export type { SessionInfo } from "../agent/store.ts";

export type Mode = "paper" | "fork" | "live";
export type TradingSessionOptions = {
  /** Default MANDATE_HOME, else ~/.mandate. */
  home?: string;
  provider?: ProviderId;
  model?: string;
  /** paper (default), fork or live. */
  env?: Mode;
  /** Highest precedence: beats auth.json and the environment. */
  apiKey?: string;
  /** A saved session id to continue. */
  resume?: string;
  /** Absolute paths of more extension entry files, loaded after <home>/extensions (such as installed packages). */
  extensions?: readonly string[];
  /** Chain clients for fork or live (ignored in paper); without them the built-in EVM venues stay off. */
  evm?: VenueContext["evm"];
  /** Replaces the model transport (tests, custom drivers); the model must still be one the provider lists. */
  driver?: SessionFactory;
  clock?: Clock;
};

export type MandateSession = TradingSession & {
  readonly home: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly env: Mode;
  readonly mandate: Mandate;
  readonly mandateHash: `0x${string}`;
  readonly venues: readonly VenueInfo[];
  /** Start notes, such as a venue left off because paper has no chain. */
  readonly warnings: readonly string[];
  portfolio(): Promise<Portfolio>;
  /** Kill switch: while on, only risk-reducing actions pass. */
  setPaused(on: boolean): void;
};

// Loose objects: the CLI owns these files and may add fields.
const Config = z.object({
  provider: z.enum(["anthropic", "openai", "oss"]).optional(),
  model: z.string().optional(),
  env: z.enum(["paper", "fork", "live"]).optional(),
  /** Venue ids to start; default every installed venue that can run in this mode. */
  enabled: z.array(z.string()).optional(),
  /** Non-secret settings per venue id. */
  venues: z.record(z.string(), z.unknown()).optional(),
  allowMainnet: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  owner: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  requireSigned: z.boolean().optional(),
});
const Auth = z.object({
  providers: z.record(z.string(), z.object({ apiKey: z.string().optional(), baseUrl: z.string().optional() })).optional(),
  venues: z.record(z.string(), z.record(z.string(), z.string())).optional(),
});
const EVM_BUILTINS = new Set(["uniswap-v4", "aave-v3", "aave-v4"]);

const mandateHome = (home?: string) => resolve(home ?? process.env.MANDATE_HOME ?? join(homedir(), ".mandate"));

/** Issues name the path only: auth.json values must never reach a message. */
function readJson<T extends z.ZodType>(file: string, schema: T): z.infer<T> {
  if (!existsSync(file)) return schema.parse({});
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const r = schema.safeParse(json);
  if (!r.success) throw new Error(`${file}: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "file"}: ${i.code}`).join("; ")}`);
  return r.data;
}

const own = <T>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);

export async function createTradingSession(o: TradingSessionOptions = {}): Promise<MandateSession> {
  const home = mandateHome(o.home);
  const clock = o.clock ?? wallClock;
  const config = readJson(join(home, "config.json"), Config);
  const auth = readJson(join(home, "auth.json"), Auth);
  const env = o.env ?? config.env ?? "paper";
  registerSecrets([o.apiKey, auth]);
  const data = join(home, "data");

  const hlPlugin = hyperliquidPlugin({ noncePath: join(data, "hl-nonce"), paperStatePath: join(data, "hl-paper.json") });
  const { set } = await loadHomeExtensions(home, { builtins: BUILTIN_VENUES.map((v) => (v.id === "hyperliquid" ? hlPlugin : v)), extra: o.extensions });
  const mandateFile = join(home, "mandate.json");
  if (!existsSync(mandateFile)) throw new Error(`no mandate at ${mandateFile}; run \`mandate init\` first`);

  const settings: Record<string, unknown> = { ...config.venues };
  // Hyperliquid trades for real only in live mode; paper and fork read the live book and simulate fills.
  const hl = own(settings, "hyperliquid");
  if (env !== "live") settings.hyperliquid = { ...(hl && typeof hl === "object" ? hl : {}), mode: "paper" };
  // Paper means no venue keys and no signer, so no plugin can place a real order in the default mode.
  const evm = env === "paper" ? undefined : o.evm;
  const enabled = config.enabled ?? set.venues.map((v) => v.id).filter((id) => evm || !EVM_BUILTINS.has(id));
  if (env !== "paper" && !config.allowMainnet && mainnetVenue(enabled, settings))
    throw new Error('a venue is set to mainnet; add "allowMainnet": true to config.json to trade real funds');
  if (evm) {
    const id = evm.deployment.chainId;
    if (!TEST_CHAINS.has(id) && !config.allowMainnet) throw new Error(`the EVM deployment is on chain ${id}, which is not a known testnet; add "allowMainnet": true to config.json to trade there`);
    const served = await evm.publicClient.getChainId().catch(() => undefined);
    if (served === undefined ? env === "live" : served !== id) throw new Error(`the EVM RPC serves chain ${served ?? "(unreachable)"}, but the deployment is for chain ${id}`);
  }
  const dir = stateDir(data, env, evm?.account);
  const { mandate, hash } = await loadSignedMandate(mandateFile, set.limitsFor, {
    requireSigned: config.requireSigned ?? env === "live",
    owner: (config.owner as `0x${string}` | undefined) ?? evm?.deployment.owner,
    chainId: evm?.deployment.chainId,
    account: evm?.account,
    registry: evm?.deployment.registry,
    versionFile: join(dir, MANDATE_VERSION_FILE),
    onchainVersion: evm && policyVersionOf(evm),
  });
  let paused = false;
  const warnings: string[] = [];
  const adapters = startVenues(set, {
    env: env === "paper" ? "paper" : "live",
    clock,
    account: evm?.account,
    evm,
    settings,
    secrets: env === "paper" ? undefined : secretSource({ auth: auth.venues, aliases: BUILTIN_SECRET_ALIASES }),
    enabled,
    paused: () => paused,
  }, warnings);
  const venues = Object.values(adapters).flatMap((a) => (a ? [{ id: a.id, kind: a.kind }] : []));

  const approvals = new ApprovalStore(clock.now, { mandateHash: hash, policyVersion: mandate.version, ...(evm ? { account: evm.account } : {}) }, join(dir, "approvals-sdk.jsonl"));
  const memory = new MemoryStore(join(home, "memory.json"), () => catalogueFromMandate(mandate), clock.now);
  const portfolio = createPortfolio({ adapters, mandate, clock, dataDir: dir });
  const pipeline = createPipeline({ adapters, approvals, portfolio: portfolio.forRisk, record: (e) => e.status === "executed" && portfolio.invalidate(), dryRun: config.dryRun ?? false, dataDir: dir });

  const provider = o.provider ?? config.provider ?? "anthropic";
  const listed = providers();
  const model = o.model ?? config.model ?? listed.providers.find((p) => p.id === provider)?.models[0];
  if (!model) throw new Error(`no model set for ${provider}; pass model or set "model" in config.json`);
  const stored = own(auth.providers, provider);
  const creds = { apiKey: o.apiKey ?? stored?.apiKey, baseURL: stored?.baseUrl };
  // checkModel's rule, also with a custom driver: a listed model (or config.json's own), unless ALLOW_CUSTOM_MODELS=true.
  const names = PROVIDER_ENV[provider];
  if (!listed.allowCustomModels && model !== config.model && !listed.providers.find((p) => p.id === provider)?.models.includes(model))
    throw new Error(`model ${model} is not enabled for ${provider}; list it in ${names.models} or set ALLOW_CUSTOM_MODELS=true`);
  if (!o.driver && !(provider === "oss" ? (creds.baseURL ?? process.env[names.baseUrl!]) : (creds.apiKey ?? process.env[names.apiKey])))
    throw new Error(`no ${provider} credentials: pass apiKey, run mandate login ${provider}, or set ${provider === "oss" ? names.baseUrl : names.apiKey}`);

  const s = tradingSession({
    provider,
    model,
    pipeline,
    approvals,
    memory,
    context: { env: env === "paper" ? "paper" : "live", clock, mandate, mandateHash: hash },
    venues,
    portfolio: portfolio.get,
    extensionNotes: set.prompts,
    store: sessionStore(join(home, "sessions"), clock),
    resume: o.resume,
    driver: o.driver ?? ((init) => openSession(provider, init, creds)),
  });
  // Assign onto the session itself: a spread would read `history` once and freeze it.
  return Object.assign(s, {
    home,
    provider,
    model,
    env,
    mandate,
    mandateHash: hash,
    venues,
    warnings,
    portfolio: portfolio.get,
    setPaused: (on: boolean) => {
      paused = on;
    },
  });
}

/** Saved sessions in the home directory, newest first. */
export function listSessions(o: { home?: string } = {}): SessionInfo[] {
  return sessionStore(join(mandateHome(o.home), "sessions")).list();
}
