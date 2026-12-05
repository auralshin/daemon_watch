// The EVM deployment file and the chain handles an adapter gets. Core, sdk, venues, host and the server all read these.
import { z } from "zod";
import type { Account, Address, Chain, PublicClient, Transport, WalletClient } from "viem";

export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s as Address);
const poolKey = z.object({ currency0: address, currency1: address, fee: z.number().int(), tickSpacing: z.number().int(), hooks: address });

// Strict on fields the harness reads, permissive on the rest (forge writes extras).
export const DeploymentSchema = z.object({
  chainId: z.number().int().positive(),
  owner: address,
  sessionKey: address,
  poolManager: address,
  registry: address,
  hook: address,
  router: address,
  account: address,
  usdc: address,
  weth: address,
  wbtc: address,
  usdcFeed: address,
  wethFeed: address,
  wbtcFeed: address,
  ethPool: poolKey,
  btcPool: poolKey.optional(),
  /** More guarded pools; the Uniswap adapter discovers every pool-key-shaped value whose hooks is `hook`. */
  pools: z.array(poolKey).optional(),
  /** GuardedLiquidityRouter (live Uniswap v4 LP); absent in deployments made before it existed. */
  liquidityRouter: address.optional(),
  startBlock: z.number().int().nonnegative(),
  localResolver: address.optional(),
  healthCheck: address.optional(),
  aaveV3Pool: address,
  aaveV4Spoke: address,
});
export type Deployment = z.infer<typeof DeploymentSchema>;
export type PoolKeyJson = Deployment["ethPool"];

export type Wallet = WalletClient<Transport, Chain, Account>;

export type EvmDeps = {
  publicClient: PublicClient<Transport, Chain>;
  /** The agent's session key: the only signer adapters use. */
  sessionWallet: Wallet;
  /** Human owner: admin and demo only, never used by an adapter on the agent path. */
  ownerWallet?: Wallet;
  /** The agent account every destination is pinned to. */
  account: Address;
  deployment: Deployment;
  /** agent-account: wrap each call in AgentAccount.execute. direct: the session key calls the target itself. */
  executeVia: "agent-account" | "direct";
  /** One send at a time per key, held until mined, so nonces never collide across venues. */
  serial: <T>(fn: () => Promise<T>) => Promise<T>;
};
