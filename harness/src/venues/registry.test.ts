import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, http, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildRegistry, withPause } from "./registry.ts";
import { loadMandate } from "../core/mandate.ts";
import type { Action, ActorContext, VenueAdapter } from "../core/types.ts";
import type { Deployment, EvmDeps } from "../core/evm.ts";

const { mandate, hash } = loadMandate(new URL("../../mandate.json", import.meta.url));
const ctx: ActorContext = { actor: "t", env: "sim", clock: { now: () => 0 }, mandate, mandateHash: hash };

describe("withPause", () => {
  const inner = {
    policy: async () => ({ pass: true as const, detail: "inner ok" }),
    riskReducing: (a: Action) => a.type === "repay",
  } as unknown as VenueAdapter;

  it("blocks new risk on every venue while paused and keeps de-risking open", async () => {
    let paused = true;
    const a = withPause(inner, () => paused);
    const borrow = { venue: "aave-v3", type: "borrow", asset: "USDC", amount: "1" } as Action;
    const repay = { venue: "aave-v3", type: "repay", asset: "USDC", amount: "1" } as Action;
    assert.match((await a.policy(borrow, ctx)).detail, /kill switch/);
    assert.equal((await a.policy(repay, ctx)).detail, "inner ok");
    paused = false;
    assert.equal((await a.policy(borrow, ctx)).detail, "inner ok");
  });

  it("keeps the adapter's own methods and private state", async () => {
    class Venue {
      #secret = "inner ok";
      async policy() {
        return { pass: true as const, detail: this.#secret };
      }
      riskReducing() {
        return false;
      }
    }
    const a = withPause(new Venue() as unknown as VenueAdapter, () => false);
    assert.equal((await a.policy({ venue: "aave-v3", type: "supply", asset: "USDC", amount: "1" }, ctx)).detail, "inner ok");
  });
});

describe("buildRegistry", () => {
  it("wires all four venues behind the kill switch", async () => {
    const transport = http("http://127.0.0.1:1");
    const chain = { id: 31337, name: "t", nativeCurrency: { name: "E", symbol: "E", decimals: 18 }, rpcUrls: { default: { http: ["http://127.0.0.1:1"] } } };
    const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
    const pool = { currency0: zeroAddress, currency1: zeroAddress, fee: 500, tickSpacing: 10, hooks: zeroAddress };
    const deployment = { chainId: 31337, ethPool: pool, startBlock: 0, ...Object.fromEntries(["owner", "sessionKey", "poolManager", "registry", "hook", "router", "account", "usdc", "weth", "wbtc", "usdcFeed", "wethFeed", "wbtcFeed", "aaveV3Pool", "aaveV4Spoke"].map((k) => [k, zeroAddress])) } as unknown as Deployment;
    const deps: EvmDeps = {
      publicClient: createPublicClient({ chain, transport }),
      sessionWallet: createWalletClient({ chain, account, transport }),
      account: zeroAddress,
      deployment,
      executeVia: "agent-account",
      serial: (fn) => fn(),
    };
    const reg = buildRegistry({ ...deps, hl: { mode: "paper", network: "mainnet" }, paused: () => true });
    assert.deepEqual(Object.keys(reg).sort(), ["aave-v3", "aave-v4", "hyperliquid", "uniswap-v4"]);
    assert.deepEqual(Object.values(reg).map((a) => `${a!.id}:${a!.kind}`).sort(), ["aave-v3:lending", "aave-v4:lending", "hyperliquid:perp", "uniswap-v4:spot"]);
    const r = await reg.hyperliquid!.policy({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.01", orderType: "ioc" }, ctx);
    assert.match(r.detail, /kill switch/);
  });
});
