// Builds the live/paper adapter set from the built-in venue plugins. The simulator builds its own registry of sim adapters.
import type { EvmDeps } from "../core/evm.ts";
import type { AdapterRegistry } from "../core/pipeline.ts";
import { wallClock } from "../core/types.ts";
import { instantiate, pluginSet, withPause } from "../sdk/loader.ts";
import uniswapV4 from "./uniswap-v4/plugin.ts";
import aaveV3 from "./aave-v3/plugin.ts";
import aaveV4 from "./aave-v4/plugin.ts";
import hyperliquid from "./hyperliquid/plugin.ts";

export { withPause };
/** The venues that ship with the harness, in registry order. */
export const BUILTIN_VENUES = [uniswapV4, aaveV3, aaveV4, hyperliquid] as const;

export type HlConfig =
  | { mode: "paper"; network: "mainnet" | "testnet" }
  | { mode: "live"; network: "mainnet" | "testnet"; agentKey: `0x${string}`; master: `0x${string}` };

export function buildRegistry(deps: EvmDeps & { hl: HlConfig; paused: () => boolean }): AdapterRegistry {
  // Plugins get the session key's clients only, never the human owner's wallet.
  const { ownerWallet: _owner, hl, paused, ...evm } = deps;
  return instantiate(pluginSet(BUILTIN_VENUES), {
    env: "live",
    clock: wallClock,
    account: deps.account,
    evm,
    paused,
    settings: { hyperliquid: hl.mode === "live" ? { mode: hl.mode, network: hl.network, master: hl.master } : { mode: hl.mode, network: hl.network } },
    secrets: (venue, name) => (venue === "hyperliquid" && name === "agentKey" && hl.mode === "live" ? hl.agentKey : undefined),
  });
}
