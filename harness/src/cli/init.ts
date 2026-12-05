// mandate init: creates the home directory with a paper-mode config, an empty 0600 auth.json and a conservative
// mandate. Existing files are kept: a signed mandate is never overwritten.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { keccak256 } from "viem";
import { DEFAULT_MODEL, PROVIDERS, ConfigSchema, ensureHome, readAuth, resolveProvider, writeAuth, writeConfig, type Config, type Paths, type ProviderName } from "../host/home.ts";

const DAY = 86_400_000;
const LENDING = { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 2, max_borrow_usd: 1_000, max_trade_usd: 1_000 };

/** Small caps, a 2% drawdown breaker, approvals above $250 and a 90-day expiry. Valid for the built-in venues. */
export function mandateTemplate(now: number) {
  return {
    mandate_id: `local-${new Date(now).toISOString().slice(0, 10)}`,
    version: 1,
    agent_id: "local-agent",
    ens_name: "local-agent.mandate.eth",
    approved_by: ["owner"],
    expires: new Date(now + 90 * DAY).toISOString().replace(/\.\d{3}Z$/, "Z"),
    portfolio: { max_drawdown_24h_pct: 2, max_gross_exposure_usd: 5_000, max_daily_turnover_usd: 10_000, auto_approve_below_usd: 250, max_actions_per_minute: 6 },
    venues: {
      hyperliquid: { markets: ["ETH", "BTC"], max_leverage: 2, max_notional_usd: 1_000, price_band_bps: 50, max_slippage_bps: 30, min_liquidation_distance_pct: 25, max_open_orders: 5, max_book_depth_share: 0.05 },
      "uniswap-v4": { pairs: [["USDC", "WETH"]], max_trade_usd: 500, max_slippage_bps: 30, max_price_deviation_vs_oracle_bps: 50 },
      "aave-v3": LENDING,
      "aave-v4": LENDING,
    },
  };
}

export type InitIo = {
  ask: (q: string, def?: string) => Promise<string>;
  secret: (q: string) => Promise<string>;
  log: (s: string) => void;
};

export async function init(p: Paths, o: { yes: boolean; io: InitIo; env?: NodeJS.ProcessEnv; now?: number }): Promise<{ created: string[]; kept: string[]; mandateHash: string }> {
  const created: string[] = [];
  const kept: string[] = [];
  ensureHome(p);

  let config: Config | undefined;
  if (existsSync(p.config)) kept.push(p.config);
  else {
    config = ConfigSchema.parse({});
    if (!o.yes) {
      const provider = await o.io.ask(`model provider (${PROVIDERS.join(", ")})`, config.provider);
      if (!(PROVIDERS as readonly string[]).includes(provider)) throw new Error(`unknown provider "${provider}"`);
      config.provider = provider as ProviderName;
      config.model = await o.io.ask("model", DEFAULT_MODEL[config.provider]);
      const env = await o.io.ask("environment (paper, fork, live)", "paper");
      if (env !== "paper" && env !== "fork" && env !== "live") throw new Error(`unknown environment "${env}"`);
      config.env = env;
    }
    writeConfig(p, config);
    created.push(p.config);
  }

  if (existsSync(p.auth)) kept.push(p.auth);
  else {
    writeAuth(p, { providers: {}, venues: {}, evm: {}, notify: {} });
    created.push(p.auth);
  }
  if (!o.yes && config) {
    const auth = readAuth(p);
    const r = resolveProvider(config.provider, auth, o.env ?? process.env);
    const entry = { ...auth.providers[config.provider] };
    if (config.provider === "oss" && !r.baseUrl) entry.baseUrl = (await o.io.ask("OpenAI-compatible base URL, e.g. http://localhost:11434/v1")) || undefined;
    if (!r.apiKey) entry.apiKey = (await o.io.secret(`${config.provider} API key (Enter to skip): `)) || undefined;
    if (entry.apiKey || entry.baseUrl) writeAuth(p, { ...auth, providers: { ...auth.providers, [config.provider]: entry } });
  }

  if (existsSync(p.mandate)) kept.push(p.mandate);
  else {
    writeFileSync(p.mandate, `${JSON.stringify(mandateTemplate(o.now ?? Date.now()), null, 2)}\n`);
    created.push(p.mandate);
  }
  return { created, kept, mandateHash: keccak256(readFileSync(p.mandate)) };
}
