// Boot-time parsing of env, the deployment file, the venue plugins and the signed mandate. A bad value stops the
// process: fail closed. With MANDATE_HOME (mandate serve), plugins, venue settings and secrets come from that home.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { DeploymentSchema, address, type Deployment } from "../core/evm.ts";
import { MANDATE_VERSION_FILE, loadSignedMandate, mandateSigPath, registryPolicyVersion } from "../core/mandate.ts";
import { wallClock, type ActorContext } from "../core/types.ts";
import { BUILTIN_VENUES, type HlConfig } from "../venues/registry.ts";
import { BUILTIN_SECRET_ALIASES, loadHomeExtensions, pluginSet, secretSource } from "../sdk/loader.ts";
import { registerSecrets } from "../security/secrets.ts";
import { hyperliquidPlugin } from "../venues/hyperliquid/plugin.ts";
import { AuthSchema, ConfigSchema as HomeConfigSchema, TEST_CHAINS, mainnetVenue, paths, readAuth, readConfig, stateDir } from "../host/home.ts";

const privateKey = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "0x-prefixed 32-byte hex").transform((s) => s as Hex);
const flag = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");
const int = (d: number) => z.coerce.number().int().positive().default(d);
const optional = <T extends z.ZodType>(s: T) => z.preprocess((v) => (v === "" ? undefined : v), s.optional());

const EnvSchema = z.object({
  PORT: int(8787),
  /** Loopback unless exposed on purpose (mandate serve --host 0.0.0.0, or the Docker image). */
  HOST: z.string().min(1).default("127.0.0.1"),
  /** The home directory to load extensions, venue settings, secrets, notify and watch from. */
  MANDATE_HOME: optional(z.string()),
  /** paper: no chain, no venue keys, Hyperliquid paper. fork / live: EVM venues on the deployment's chain. */
  MANDATE_ENV: z.enum(["paper", "fork", "live"]).default("fork"),
  /** Comma-separated venue ids to start ("" starts none); unset: every installed venue that can run in MANDATE_ENV. */
  ENABLED_VENUES: z.string().optional(),
  ALLOW_MAINNET: flag.default(false),
  /** Start watch mode at boot (mandate watch); otherwise POST /api/watch/start. */
  WATCH_START: flag.default(false),
  /** Turnover, NAV samples, approvals and the Hyperliquid paper account persist here; unset keeps them in memory. */
  DATA_DIR: optional(z.string()),
  /** Default: required in live. */
  REQUIRE_SIGNED_MANDATE: optional(flag),
  /** Who must have signed mandate.sig.json; default the home config's owner, else the deployment's owner. */
  MANDATE_OWNER: optional(address),
  CHAIN_ID: int(31337),
  ANVIL_URL: z.url().default("http://127.0.0.1:8545"),
  EXPLORER_URL: z.string().default(""),
  PUBLIC_URL: optional(z.url()),
  DEPLOYMENT_FILE: optional(z.string()),
  MANDATE_FILE: optional(z.string()),
  MEMORY_FILE: optional(z.string()),
  AGENT_SESSION_KEY: privateKey,
  OWNER_PRIVATE_KEY: optional(privateKey),
  EXECUTE_VIA: z.enum(["agent-account", "direct"]).default("agent-account"),
  ADMIN_TOKEN: z.string().default(""),
  AGENT_TOKEN: z.string().default(""),
  DRY_RUN: flag.default(true),
  TRUST_PROXY: flag.default(false),
  HL_MODE: z.enum(["paper", "live"]).default("paper"),
  HL_NETWORK: optional(z.enum(["mainnet", "testnet"])),
  HL_AGENT_KEY: optional(privateKey),
  HL_MASTER: optional(address),
  ENS_NAME: optional(z.string().min(3)),
  ENS_RPC_URL: optional(z.url()),
  ENS_RESOLVER: optional(address),
  ENS_PRIVATE_KEY: optional(privateKey),
  ENS_EXPLORER_URL: z.string().default(""),
  DEMO_RATE_PER_MIN: int(10),
  DEMO_PER_HOUR: int(300),
  PREVIEW_RATE_PER_MIN: int(60),
  PREVIEW_PER_HOUR: int(3000),
  AGENT_RATE_PER_MIN: int(3),
  AGENT_RUNS_PER_HOUR: int(30),
  SIM_RATE_PER_MIN: int(6),
  SIM_PER_HOUR: int(120),
});

/** Live trading needs its own keys; paper trading reads public mainnet data. MANDATE_ENV=paper keeps it paper. */
function parseHl(e: z.infer<typeof EnvSchema>): HlConfig {
  if (e.HL_MODE === "paper" || e.MANDATE_ENV === "paper") return { mode: "paper", network: e.HL_NETWORK ?? "mainnet" };
  if (e.HL_NETWORK === "mainnet" && !e.ALLOW_MAINNET) throw new Error("HL_MODE=live on HL_NETWORK=mainnet needs ALLOW_MAINNET=true");
  if (!e.HL_AGENT_KEY || !e.HL_MASTER) throw new Error("HL_MODE=live needs HL_AGENT_KEY and HL_MASTER");
  return { mode: "live", network: e.HL_NETWORK ?? "testnet", agentKey: e.HL_AGENT_KEY, master: e.HL_MASTER };
}

function readDeployment(file: string | URL): Deployment {
  try {
    return DeploymentSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (err) {
    const why = err instanceof z.ZodError ? err.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : (err as Error).message;
    throw new Error(`deployment file ${file instanceof URL ? file.pathname : file} is missing or stale (${why}); run \`npm run fork-setup\` against the fork`);
  }
}

const EVM_BUILTINS = new Set(["uniswap-v4", "aave-v3", "aave-v4"]);

async function parseConfig(raw: NodeJS.ProcessEnv) {
  const e = EnvSchema.parse(raw);
  const deploymentFile = e.DEPLOYMENT_FILE ?? new URL(`../../deployments/${e.CHAIN_ID}.json`, import.meta.url);
  const deployment = readDeployment(deploymentFile);
  if (deployment.chainId !== e.CHAIN_ID) throw new Error(`deployment is for chain ${deployment.chainId}, CHAIN_ID is ${e.CHAIN_ID}`);
  const chain = e.MANDATE_ENV !== "paper";
  if (chain && !TEST_CHAINS.has(deployment.chainId) && !e.ALLOW_MAINNET) throw new Error(`the deployment is on chain ${deployment.chainId}, which is not a known testnet; set ALLOW_MAINNET=true to trade there`);
  const hl = parseHl(e);

  const homePaths = e.MANDATE_HOME ? paths(e.MANDATE_HOME) : undefined;
  const home = homePaths ? { config: readConfig(homePaths), auth: readAuth(homePaths) } : { config: HomeConfigSchema.parse({}), auth: AuthSchema.parse({}) };
  registerSecrets(home.auth);
  const dataDir = e.DATA_DIR ?? homePaths?.data;
  // Its own paper account file: one writer per file, and the CLI may run on this home at the same time.
  const builtins = dataDir ? BUILTIN_VENUES.map((v) => (v.id === "hyperliquid" ? hyperliquidPlugin({ noncePath: join(dataDir, "hl-nonce"), paperStatePath: join(dataDir, "hl-paper-serve.json") }) : v)) : BUILTIN_VENUES;
  if (homePaths) await import("../cli/resolve.ts"); // extensions import mandate-harness/*
  const plugins = homePaths ? await loadHomeExtensions(homePaths.home, { builtins }) : { set: pluginSet(builtins), extensions: [] };
  const enabled = e.ENABLED_VENUES !== undefined ? e.ENABLED_VENUES.split(",").map((s) => s.trim()).filter(Boolean) : plugins.set.venues.map((v) => v.id).filter((id) => chain || !EVM_BUILTINS.has(id));
  const hlSettings = Object(Object.hasOwn(home.config.venues, "hyperliquid") ? home.config.venues.hyperliquid : undefined) as object;
  const settings: Record<string, unknown> = { ...home.config.venues, hyperliquid: { ...hlSettings, mode: hl.mode, network: hl.network, ...(hl.mode === "live" ? { master: hl.master } : {}) } };
  const mainnet = chain && !e.ALLOW_MAINNET && mainnetVenue(enabled, settings);
  if (mainnet) throw new Error(`venue ${mainnet} is set to mainnet; set ALLOW_MAINNET=true to trade real funds`);

  const mandateFile = e.MANDATE_FILE ?? new URL("../../mandate.json", import.meta.url);
  const owner = e.MANDATE_OWNER ?? (home.config.owner as Address | undefined) ?? (chain ? deployment.owner : undefined);
  const requireSigned = e.REQUIRE_SIGNED_MANDATE ?? home.config.requireSigned ?? e.MANDATE_ENV === "live";
  // Not the CLI's folder: the server keeps its own paper account, so a NAV series must never mix the two.
  const serveDir = dataDir ? `${stateDir(dataDir, e.MANDATE_ENV, chain ? deployment.account : undefined)}-serve` : undefined;
  const { mandate, bytes, hash, signature } = await loadSignedMandate(mandateFile, plugins.set.limitsFor, {
    requireSigned,
    owner,
    versionFile: serveDir && join(serveDir, MANDATE_VERSION_FILE),
    ...(chain
      ? {
          chainId: deployment.chainId,
          account: deployment.account,
          registry: deployment.registry,
          onchainVersion: () => registryPolicyVersion(createPublicClient({ transport: http(e.ANVIL_URL) }), deployment.registry, deployment.account),
        }
      : {}),
  });
  return {
    env: e.MANDATE_ENV,
    host: e.HOST,
    home: homePaths,
    allowMainnet: e.ALLOW_MAINNET,
    plugins,
    enabled,
    settings,
    /** Paper means no venue keys. */
    secrets: chain ? secretSource({ auth: home.auth.venues, env: raw, aliases: BUILTIN_SECRET_ALIASES }) : undefined,
    dataDir,
    stateDir: serveDir,
    signature,
    /** Who the signature was checked against. */
    owner,
    /** Warn about a missing or bad signature only once the operator has opted into signing. */
    signatureExpected: requireSigned || !!owner || existsSync(mandateSigPath(mandateFile)),
    agent: { provider: home.config.provider, model: home.config.model },
    notify: home.config.notify ? { config: home.config.notify, secrets: home.auth.notify } : undefined,
    watch: home.config.watch,
    watchStart: e.WATCH_START,
    port: e.PORT,
    rpcUrl: e.ANVIL_URL,
    explorerUrl: e.EXPLORER_URL,
    publicUrl: e.PUBLIC_URL,
    memoryFile: e.MEMORY_FILE,
    sessionKey: e.AGENT_SESSION_KEY,
    ownerKey: e.OWNER_PRIVATE_KEY,
    executeVia: e.EXECUTE_VIA,
    adminToken: e.ADMIN_TOKEN,
    agentToken: e.AGENT_TOKEN,
    dryRun: e.DRY_RUN,
    trustProxy: e.TRUST_PROXY,
    hl,
    ens: {
      name: e.ENS_NAME ?? mandate.ens_name,
      rpcUrl: e.ENS_RPC_URL ?? e.ANVIL_URL,
      resolver: e.ENS_RESOLVER,
      key: e.ENS_PRIVATE_KEY ?? e.OWNER_PRIVATE_KEY,
      explorerUrl: e.ENS_EXPLORER_URL,
    },
    limits: {
      demo: { perMinute: e.DEMO_RATE_PER_MIN, perHour: e.DEMO_PER_HOUR },
      preview: { perMinute: e.PREVIEW_RATE_PER_MIN, perHour: e.PREVIEW_PER_HOUR },
      agent: { perMinute: e.AGENT_RATE_PER_MIN, perHour: e.AGENT_RUNS_PER_HOUR },
      sim: { perMinute: e.SIM_RATE_PER_MIN, perHour: e.SIM_PER_HOUR },
    },
    deployment,
    mandate,
    mandateBytes: bytes,
    mandateHash: hash,
  };
}

export const config = await parseConfig(process.env);

/** The context every gate sees. `actor` comes from the authenticated route, never from model text. */
export function actorContext(actor: string): ActorContext {
  return { actor, env: config.env === "paper" ? "paper" : "live", clock: wallClock, mandate: config.mandate, mandateHash: config.mandateHash };
}
