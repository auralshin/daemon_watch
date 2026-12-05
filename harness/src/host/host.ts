// The trading runtime the CLI modes share, built from ~/.mandate: plugins (built-ins, extensions, packages), the
// signed mandate, venue adapters with only their own secrets, the gate pipeline, approvals, memory and portfolio.
// Never imports server/config.ts or server/chain.ts: those parse the server's environment at import.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Deployment, EvmDeps } from "../core/evm.ts";
import { MANDATE_VERSION_FILE, loadSignedMandate, mandateSigPath, registryPolicyVersion, type Mandate, type MandateSigCheck } from "../core/mandate.ts";
import { createPipeline, type AdapterRegistry } from "../core/pipeline.ts";
import { createPortfolio, type LivePortfolio } from "../core/portfolio.ts";
import { BUILTIN_VENUES } from "../venues/registry.ts";
import { wallClock, type Env, type Pipeline, type VenueKind } from "../core/types.ts";
import { BUILTIN_SECRET_ALIASES, instantiate, loadHomeExtensions, secretSource, type PluginSet } from "../sdk/loader.ts";
import { hyperliquidPlugin } from "../venues/hyperliquid/plugin.ts";
import { ApprovalStore } from "../security/approvals.ts";
import { MemoryStore, catalogueFromMandate } from "../security/memory.ts";
import { cleanDeep, registerSecrets } from "../security/secrets.ts";
import { createNotifier, type Notifier } from "../notify/notify.ts";
import type { RunContext } from "../agent/tools.ts";
import { TEST_CHAINS, authModeWarning, mainnetVenue, stateDir, type Auth, type Config, type Paths } from "./home.ts";

/** anvil's public test key #1: only ever signs on a local fork (dev.sh uses the same default). */
export const ANVIL_SESSION_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
export const EVM_BUILTINS = ["uniswap-v4", "aave-v3", "aave-v4"];

export type Host = {
  config: Config;
  paths: Paths;
  set: PluginSet;
  extensions: string[];
  mandate: Mandate;
  mandateHash: `0x${string}`;
  adapters: AdapterRegistry;
  venues: { id: string; kind: VenueKind }[];
  approvals: ApprovalStore;
  memory: MemoryStore;
  portfolio: LivePortfolio;
  pipeline: Pipeline;
  context: RunContext;
  paused: { value: boolean };
  warnings: string[];
  /** The owner signature over mandate.json, checked at start. */
  signature: MandateSigCheck;
  /** Where turnover, NAV samples and approvals persist for this environment and account. */
  stateDir: string;
  /** Kill-switch and watch notices. No approve/reject links: only the process serving /approve may send those. */
  notifier?: Notifier;
};

// ---------- extensions ----------
/** Built-ins first, with Hyperliquid's nonce and paper account in the home data dir (the package dir may not be writable). */
export async function loadSet(p: Paths): Promise<{ set: PluginSet; extensions: string[] }> {
  const hl = hyperliquidPlugin({ noncePath: join(p.data, "hl-nonce"), paperStatePath: join(p.data, "hl-paper.json") });
  return loadHomeExtensions(p.home, { builtins: BUILTIN_VENUES.map((v) => (v.id === "hyperliquid" ? hl : v)) });
}

// ---------- chain ----------
function serialQueue() {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };
}

export function evmDeps(c: NonNullable<Config["evm"]>, sessionKey: string): Omit<EvmDeps, "ownerWallet"> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(sessionKey)) throw new Error("the EVM session key must be a 0x-prefixed 32-byte hex key");
  if (!existsSync(c.deployment)) throw new Error(`deployment file ${c.deployment} not found; run mandate fork up`);
  const deployment = JSON.parse(readFileSync(c.deployment, "utf8")) as Deployment;
  if (!Number.isInteger(deployment.chainId) || !/^0x[0-9a-fA-F]{40}$/.test(String(deployment.account))) throw new Error(`deployment file ${c.deployment} has no chainId or account`);
  const chain = defineChain({ id: deployment.chainId, name: `chain-${deployment.chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [c.rpcUrl] } } });
  return {
    publicClient: createPublicClient({ chain, transport: http(c.rpcUrl) }),
    sessionWallet: createWalletClient({ chain, account: privateKeyToAccount(sessionKey as Hex), transport: http(c.rpcUrl) }),
    account: deployment.account,
    deployment,
    executeVia: c.executeVia,
    serial: serialQueue(),
  };
}

/**
 * Paper has no chain: a venue that needs one (sdk requireEvm) is skipped with a warning instead of stopping the start.
 * Any other start failure still stops it.
 */
export function startVenues(set: PluginSet, host: Parameters<typeof instantiate>[1], warnings: string[]): AdapterRegistry {
  if (host.env !== "paper") return instantiate(set, host);
  const out: AdapterRegistry = {};
  for (const id of new Set(set.venues.map((v) => v.id))) {
    if (host.enabled && !host.enabled.includes(id)) continue;
    try {
      Object.assign(out, instantiate(set, { ...host, enabled: [id] }));
    } catch (e) {
      // requireEvm's wording: the sdk exports no typed error for it.
      if (!(e instanceof Error && e.message.includes("needs an EVM chain"))) throw e;
      warnings.push(`venue ${id} needs an EVM chain, so it is off in paper mode; run mandate fork up to trade it on a fork`);
    }
  }
  return out;
}

const own = (o: Readonly<Record<string, unknown>>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

/** Hyperliquid follows the environment: live (testnet unless set) only in live; anywhere else paper, whatever the settings say. */
export function venueSettings(c: Config): Record<string, unknown> {
  const set = Object(own(c.venues, "hyperliquid")) as object;
  return { ...c.venues, hyperliquid: c.env === "live" ? { mode: "live", network: "testnet", ...set } : { network: "mainnet", ...set, mode: "paper" } };
}

/** Any chain but a known testnet needs allowMainnet, and the RPC must serve the chain the deployment was made for. */
async function checkChain(evm: Omit<EvmDeps, "ownerWallet">, c: Config & { evm: NonNullable<Config["evm"]> }, warnings: string[]): Promise<void> {
  const id = evm.deployment.chainId;
  if (!TEST_CHAINS.has(id) && !c.allowMainnet) throw new Error(`the deployment is on chain ${id}, which is not a known testnet; set "allowMainnet": true in config.json to trade there`);
  await checkRpcChain(evm.publicClient, id, c.evm.rpcUrl, c.env === "live", warnings);
}

/** The RPC's eth_chainId must be the deployment's; live refuses to start when it cannot be read. */
export async function checkRpcChain(client: { getChainId(): Promise<number> }, id: number, rpcUrl: string, live: boolean, warnings: string[]): Promise<void> {
  const host = new URL(rpcUrl).host;
  const served = await client.getChainId().catch(() => undefined);
  if (served === undefined) {
    if (live) throw new Error(`could not read the chain id from ${host}; refusing to trade live without checking it`);
    warnings.push(`could not read the chain id from ${host}; EVM venues will fail until it answers`);
  } else if (served !== id) throw new Error(`${host} serves chain ${served}, but the deployment is for chain ${id}`);
}

/** Read only when asked: loadSignedMandate asks for a valid signature alone. */
export const policyVersionOf = (e: Pick<EvmDeps, "publicClient" | "deployment" | "account">) => () => registryPolicyVersion(e.publicClient, e.deployment.registry, e.account);

function ownerOf(key: string | undefined): `0x${string}` | undefined {
  return key && /^0x[0-9a-fA-F]{64}$/.test(key) ? privateKeyToAccount(key as Hex).address : undefined;
}

export async function createHost(o: { paths: Paths; config: Config; auth: Auth; env?: NodeJS.ProcessEnv }): Promise<Host> {
  const { paths: p, config: c, auth } = o;
  const env = o.env ?? process.env;
  const warnings: string[] = [];
  const loose = authModeWarning(p);
  if (loose) warnings.push(loose);
  // Redacted wherever text leaves the process, like env secrets: auth.json values and a keyed RPC URL.
  registerSecrets([auth, c.evm?.rpcUrl]);
  const { set, extensions } = await loadSet(p);
  if (!existsSync(p.mandate)) throw new Error(`no mandate at ${p.mandate}; run mandate init`);

  let evm: Omit<EvmDeps, "ownerWallet"> | undefined;
  if (c.env !== "paper" && c.evm) {
    const key = auth.evm.sessionKey ?? env.AGENT_SESSION_KEY ?? (c.env === "fork" ? ANVIL_SESSION_KEY : undefined);
    if (!key) throw new Error("live EVM trading needs a session key: mandate keys set evm sessionKey");
    evm = evmDeps(c.evm, key);
    await checkChain(evm, { ...c, evm: c.evm }, warnings);
  }
  const owner = (c.owner as `0x${string}` | undefined) ?? evm?.deployment.owner ?? ownerOf(auth.evm.ownerKey);
  const dir = stateDir(p.data, c.env, evm?.account);
  const { mandate, hash, signature } = await loadSignedMandate(p.mandate, set.limitsFor, {
    requireSigned: c.requireSigned ?? c.env === "live",
    owner,
    chainId: evm?.deployment.chainId,
    account: evm?.account,
    registry: evm?.deployment.registry,
    versionFile: join(dir, MANDATE_VERSION_FILE),
    onchainVersion: evm && policyVersionOf(evm),
  });
  // Only once the operator has opted into signing (an owner or a signature file): paper users are not nagged.
  if (!signature.ok && (c.owner || evm || existsSync(mandateSigPath(p.mandate)))) warnings.push(`mandate not signed by the owner: ${signature.reason}`);
  const settings = venueSettings(c);
  const mainnet = c.env !== "paper" && !c.allowMainnet && mainnetVenue(c.enabled, settings);
  if (mainnet) throw new Error(`venue ${mainnet} is set to mainnet; set "allowMainnet": true in config.json to trade real funds`);
  if (c.allowMainnet && c.env === "live") warnings.push("allowMainnet is on: live orders can reach mainnet");
  for (const id of c.enabled) if (!set.venues.some((v) => v.id === id)) warnings.push(`venue ${id} is enabled in config.json but not installed`);

  const paused = { value: false };
  const adapters = startVenues(set, {
    env: c.env === "paper" ? "paper" : "live",
    clock: wallClock,
    account: evm?.account,
    evm,
    settings,
    // Paper means no venue keys, so no plugin can place a real order in the default mode.
    secrets: c.env === "paper" ? undefined : secretSource({ auth: auth.venues, env, aliases: BUILTIN_SECRET_ALIASES }),
    enabled: c.enabled,
    paused: () => paused.value,
  }, warnings);
  const venues = Object.values(adapters).flatMap((a) => (a ? [{ id: a.id, kind: a.kind }] : []));
  // Its own file: one live store per approvals file, and `mandate serve` may run on this home at the same time.
  const approvals = new ApprovalStore(wallClock.now, { chainId: evm?.deployment.chainId, account: evm?.account, mandateHash: hash, policyVersion: mandate.version }, join(dir, "approvals-cli.jsonl"));
  const memory = new MemoryStore(p.memory, () => ({ ...catalogueFromMandate(mandate), addresses: new Set(evm ? [evm.account.toLowerCase()] : []) }));
  const portfolio = createPortfolio({ adapters, mandate, clock: wallClock, ttlMs: 5000, dataDir: dir });
  const inner = createPipeline({
    adapters,
    approvals,
    portfolio: portfolio.forRisk,
    record: (e) => e.status === "executed" && portfolio.invalidate(),
    dryRun: c.dryRun,
    dataDir: dir,
  });
  // Gate details can echo rejected input or error text: clean them before any screen, model or client sees them.
  const pipeline: Pipeline = { preview: async (raw, ctx) => cleanDeep(await inner.preview(raw, ctx)), execute: async (raw, ctx) => cleanDeep(await inner.execute(raw, ctx)) };
  const venueEnv: Env = c.env === "paper" ? "paper" : "live";
  return {
    config: c, paths: p, set, extensions, mandate, mandateHash: hash, adapters, venues, approvals, memory, portfolio, pipeline,
    context: { env: venueEnv, clock: wallClock, mandate, mandateHash: hash }, paused, warnings, signature, stateDir: dir,
    notifier: c.notify ? createNotifier({ ...c.notify, publicBaseUrl: undefined }, auth.notify) : undefined,
  };
}
