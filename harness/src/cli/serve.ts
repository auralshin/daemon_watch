// mandate serve: the existing web terminal, REST API and /mcp, configured from the home directory. The server reads
// its settings from the environment at import, so the environment is set first and the server imported after.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyProvider, resolveProvider, type Auth, type Config, type Paths } from "../host/home.ts";
import { ANVIL_SESSION_KEY, venueSettings } from "../host/host.ts";

const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const DEFAULT_DEPLOYMENT = fileURLToPath(new URL("../../deployments/31337.json", import.meta.url));

function chainIdOf(file: string | undefined): string | undefined {
  try {
    const id = (JSON.parse(readFileSync(file!, "utf8")) as { chainId?: unknown }).chainId;
    return Number.isInteger(id) ? String(id) : undefined;
  } catch {
    return undefined;
  }
}

export function serverEnv(p: Paths, c: Config, auth: Auth, flags: { port?: string; host?: string }, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const hl = venueSettings(c).hyperliquid as { network?: string; master?: string };
  const set = (k: string, v: string | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  set("PORT", flags.port ?? env.PORT ?? "8787");
  set("HOST", flags.host ?? env.HOST ?? "127.0.0.1");
  set("MANDATE_HOME", p.home);
  set("MANDATE_ENV", c.env);
  set("ENABLED_VENUES", c.enabled.join(","));
  set("ALLOW_MAINNET", String(c.allowMainnet));
  set("MANDATE_FILE", p.mandate);
  set("MEMORY_FILE", p.memory);
  set("DRY_RUN", String(c.dryRun));
  set("HL_MODE", c.env === "live" ? "live" : "paper");
  set("HL_NETWORK", hl.network);
  if (c.env === "live") {
    set("HL_AGENT_KEY", auth.venues.hyperliquid?.agentKey ?? env.HL_AGENT_KEY);
    set("HL_MASTER", hl.master ?? env.HL_MASTER);
  }
  set("ANVIL_URL", c.evm?.rpcUrl ?? env.ANVIL_URL);
  set("EXECUTE_VIA", c.evm?.executeVia ?? env.EXECUTE_VIA);
  set("DEPLOYMENT_FILE", c.evm?.deployment ?? env.DEPLOYMENT_FILE ?? (existsSync(DEFAULT_DEPLOYMENT) ? DEFAULT_DEPLOYMENT : undefined));
  set("CHAIN_ID", chainIdOf(out.DEPLOYMENT_FILE));
  set("AGENT_SESSION_KEY", auth.evm.sessionKey ?? env.AGENT_SESSION_KEY ?? (c.env === "live" ? undefined : ANVIL_SESSION_KEY));
  set("OWNER_PRIVATE_KEY", auth.evm.ownerKey ?? env.OWNER_PRIVATE_KEY);
  applyProvider(c.provider, c.model, resolveProvider(c.provider, auth, env), out);
  return out;
}

export async function serve(p: Paths, c: Config, auth: Auth, flags: { port?: string; host?: string; watch?: boolean }): Promise<void> {
  const env = serverEnv(p, c, auth, flags);
  if (flags.watch) env.WATCH_START = "true";
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  if (env.HOST !== "127.0.0.1" && env.HOST !== "localhost" && env.HOST !== "::1")
    process.stderr.write(`note: the server listens on ${env.HOST}:${env.PORT}; anyone who can reach it can see your portfolio and preview trades. Set AGENT_TOKEN and ADMIN_TOKEN, and keep the port firewalled.\n`);
  await import(new URL(`../server${ext}`, import.meta.url).href);
}
