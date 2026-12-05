// Clients for the anvil mainnet fork, built once from config. Adapters receive these as EvmDeps.
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, type Abi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { config } from "./config.ts";
import type { EvmDeps } from "../core/evm.ts";
import registryAbi from "../../abi/MandateRegistry.json" with { type: "json" };
import hookAbi from "../../abi/GuardHook.json" with { type: "json" };
import routerAbi from "../../abi/GuardedRouter.json" with { type: "json" };
import accountAbi from "../../abi/AgentAccount.json" with { type: "json" };
import feedAbi from "../../abi/DemoPriceFeed.json" with { type: "json" };
import resolverAbi from "../../abi/LocalTextResolver.json" with { type: "json" };

export const abis = {
  registry: registryAbi as Abi,
  hook: hookAbi as Abi,
  router: routerAbi as Abi,
  account: accountAbi as Abi,
  token: erc20Abi as Abi,
  feed: feedAbi as Abi,
  resolver: resolverAbi as Abi,
};

const d = config.deployment;
export const chain = defineChain({
  id: d.chainId,
  name: `fork-${d.chainId}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [config.rpcUrl] } },
});

export const publicClient = createPublicClient({ chain, transport: http(config.rpcUrl) });
export const sessionAccount = privateKeyToAccount(config.sessionKey);
export const sessionWallet = createWalletClient({ chain, account: sessionAccount, transport: http(config.rpcUrl) });
export const ownerWallet = config.ownerKey ? createWalletClient({ chain, account: privateKeyToAccount(config.ownerKey), transport: http(config.rpcUrl) }) : undefined;

export type TokenInfo = { symbol: string; address: `0x${string}`; decimals: number; feed: `0x${string}` };
export const tokens: Record<string, TokenInfo> = {
  USDC: { symbol: "USDC", address: d.usdc, decimals: 6, feed: d.usdcFeed },
  WETH: { symbol: "WETH", address: d.weth, decimals: 18, feed: d.wethFeed },
  WBTC: { symbol: "WBTC", address: d.wbtc, decimals: 8, feed: d.wbtcFeed },
};

/** A FIFO queue: tasks run one at a time, so nonces from one key never collide. */
export function makeQueue() {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };
}
/** Session-key sends. */
export const serial = makeQueue();
/** Owner-key sends (admin, demo setup), separate from the agent's nonce stream. */
export const ownerSerial = makeQueue();

export const evm: EvmDeps = {
  publicClient,
  sessionWallet,
  ownerWallet,
  account: d.account,
  deployment: d,
  executeVia: config.executeVia,
  serial,
};

export type OnchainMandate = { active: boolean; paused: boolean; policyVersion: bigint; maxTradeUsd: bigint; maxOracleDeviationBps: number; maxSlippageBps: number; mandateHash: `0x${string}`; maxDailyUsd: bigint };

/** The registry's view of this agent plus both kill switches (registry and account). */
export async function onchainMandate(): Promise<OnchainMandate & { status: "active" | "paused" | "inactive" }> {
  const [m, globalPaused, accountPaused] = await Promise.all([
    publicClient.readContract({ address: d.registry, abi: abis.registry, functionName: "mandateOf", args: [d.account] }) as Promise<OnchainMandate>,
    publicClient.readContract({ address: d.registry, abi: abis.registry, functionName: "globalPaused" }) as Promise<boolean>,
    publicClient.readContract({ address: d.account, abi: abis.account, functionName: "paused" }) as Promise<boolean>,
  ]);
  return { ...m, status: globalPaused || m.paused || accountPaused ? "paused" : m.active ? "active" : "inactive" };
}
export const onchainStatus = async () => (await onchainMandate()).status;
