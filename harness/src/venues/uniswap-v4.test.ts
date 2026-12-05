// Fork tests: they warp time and revert state, so they run only against a fork named explicitly, never the demo's.
// Env: FORK_TEST_URL and FORK_TEST_DEPLOYMENT (a deployment file written by scripts/fork-setup.ts with DEPLOYMENT_OUT).
import { afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BaseError, createPublicClient, createTestClient, createWalletClient, decodeErrorResult, encodeFunctionData, erc20Abi, formatUnits, http, isAddressEqual, parseAbi, type Abi, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import accountJson from "../../abi/AgentAccount.json" with { type: "json" };
import registryJson from "../../abi/MandateRegistry.json" with { type: "json" };
import type { Deployment } from "../core/evm.ts";
import { loadMandate } from "../core/mandate.ts";
import { createPipeline } from "../core/pipeline.ts";
import type { ActorContext, Portfolio, VenueSnapshot } from "../core/types.ts";
import { decodeRevert } from "./revert.ts";
import { ApprovalStore } from "../security/approvals.ts";
import { createUniswapV4Adapter } from "./uniswap-v4.ts";

const url = process.env.FORK_TEST_URL ?? "";
const file = process.env.FORK_TEST_DEPLOYMENT ?? "";
// Anvil's public test keys; fork-setup deploys with these.
const OWNER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const SESSION = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const ATTACKER = "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0";

const { mandate, hash } = loadMandate(new URL("../../mandate.json", import.meta.url));

async function reachable(): Promise<Deployment | undefined> {
  if (!url || !file) return undefined;
  try {
    const pc = createPublicClient({ transport: http(url) });
    const d = JSON.parse(readFileSync(file, "utf8")) as Deployment;
    if ((await pc.getChainId()) !== d.chainId) return undefined;
    return (await pc.getCode({ address: d.router })) ? d : undefined;
  } catch {
    return undefined;
  }
}
const d = await reachable();

describe("uniswap-v4 adapter on the fork", { skip: d ? false : "set FORK_TEST_URL and FORK_TEST_DEPLOYMENT to a prepared fork" }, () => {
  const dep = d!;
  const testClient = createTestClient({ mode: "anvil", transport: http(url) });
  const chain = { id: dep.chainId, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } };
  const publicClient = createPublicClient({ chain, transport: http(url) });
  const sessionWallet = createWalletClient({ chain, account: SESSION, transport: http(url) });
  const ownerWallet = createWalletClient({ chain, account: OWNER, transport: http(url) });
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };
  const adapter = createUniswapV4Adapter({ publicClient, sessionWallet, ownerWallet, account: dep.account, deployment: dep, executeVia: "agent-account", serial });
  const ctx: ActorContext = { actor: "test", env: "live", clock: { now: () => Date.now() }, mandate, mandateHash: hash };
  const portfolio: Portfolio = { asOf: 0, navUsd: 0, grossExposureUsd: 0, venues: [], exposure: [], risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" } };
  const pipeline = () => createPipeline({ adapters: { "uniswap-v4": adapter }, approvals: new ApprovalStore(), portfolio: async () => portfolio, dryRun: false });
  const swap = (amountIn: string, extra: Record<string, unknown> = {}) => ({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn, ...extra });
  const ownerTx = async (address: Hex, abi: Abi, functionName: string, args: unknown[]) =>
    publicClient.waitForTransactionReceipt({ hash: await ownerWallet.writeContract({ address, abi, functionName, args }) });

  let snap: Hex;
  before(async () => {
    await testClient.setBalance({ address: SESSION.address, value: 10n ** 21n });
  });
  beforeEach(async () => {
    snap = await testClient.snapshot();
  });
  afterEach(async () => {
    await testClient.revert({ id: snap });
  });

  it("rejects pairs outside the mandate and foreign recipients at policy", async () => {
    const pair = await adapter.policy({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WBTC", amountIn: "10" }, ctx);
    assert.equal(pair.pass, false);
    assert.match(pair.nearest ?? "", /USDC\/WETH/);
    const thief = await adapter.policy({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "10", recipient: ATTACKER }, ctx);
    assert.match(thief.detail, /pinned/);
    assert.equal((await adapter.policy({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "10" }, ctx)).pass, true);
  });

  it("caps size with a nearest passing amount and rejects excess decimals", async () => {
    const big = await adapter.risk({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "20000" }, ctx);
    assert.equal(big.pass, false);
    assert.match(big.nearest ?? "", /^amountIn 5000 USDC/);
    const dust = await adapter.risk({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "1.1234567" }, ctx);
    assert.match(dust.detail, /decimals/);
  });

  it("executes a swap through every gate and reconciles from the Swapped event", async () => {
    const before = await publicClient.readContract({ address: dep.weth, abi: erc20Abi, functionName: "balanceOf", args: [dep.account] });
    const r = await pipeline().execute(swap("1000"), ctx);
    assert.equal(r.status, "executed", JSON.stringify(r.gates));
    assert.equal(r.gates.map((g) => g.n).join(","), "1,2,3,4,5,6,7,8");
    const after = await publicClient.readContract({ address: dep.weth, abi: erc20Abi, functionName: "balanceOf", args: [dep.account] });
    assert.ok(after > before);
    assert.ok(Math.abs((r.usdNotional ?? 0) - 1000) < 1);
  });

  it("keeps a valid deadline after the chain sat idle", async () => {
    await testClient.increaseTime({ seconds: 600 });
    assert.equal((await pipeline().execute(swap("100"), ctx)).status, "executed");
  });

  it("adds an exact approval when the router allowance is gone", async () => {
    const zero = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [dep.router, 0n] });
    await ownerTx(dep.account, accountJson as Abi, "execute", [dep.usdc, 0n, zero]);
    const r = await pipeline().execute(swap("250"), ctx);
    assert.equal(r.status, "executed", JSON.stringify(r.gates));
    assert.match(r.gates.find((g) => g.n === 5)!.detail, /exact approval/);
  });

  it("serialises concurrent sends from the shared session key", async () => {
    const p = pipeline();
    const rs = await Promise.all([p.execute(swap("100"), ctx), p.execute(swap("120"), ctx)]);
    assert.deepEqual(rs.map((r) => r.status), ["executed", "executed"]);
  });

  it("fails closed on a stale oracle and on the on-chain kill switch", async () => {
    await ownerTx(dep.registry, registryJson as Abi, "setPaused", [dep.account, true]);
    assert.match((await adapter.policy({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "10" }, ctx)).detail, /kill switch/);
    await testClient.increaseTime({ seconds: 31 * 86_400 });
    await testClient.mine({ blocks: 1 });
    const r = await adapter.risk({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "10" }, ctx);
    assert.match(r.detail, /failing closed: oracle price .* stale/);
    assert.ok((await adapter.snapshot()).error);
  });

  it("snapshots spot balances in USD", async () => {
    const s = await adapter.snapshot();
    assert.equal(s.error, undefined);
    assert.deepEqual(s.positions.map((p) => p.asset).sort(), ["USDC", "WBTC", "WETH"]);
    assert.ok((s.equityUsd ?? 0) > 50_000);
  });

  // ---------- live LP through the GuardedLiquidityRouter ----------
  const lpRouter = (dep as Deployment & { liquidityRouter: Address }).liquidityRouter;
  const lp = (type: "lp-add" | "lp-remove", amountUsd: string, lowerPx: string, upperPx: string, pair: [string, string] = ["USDC", "WETH"]) => ({ venue: "uniswap-v4" as const, type, pair, lowerPx, upperPx, amountUsd });
  const usdOf = async (token: Address, amount: bigint) => Number(formatUnits((await publicClient.readContract({ address: dep.registry, abi: registryJson as Abi, functionName: "usdValue", args: [token, amount] })) as bigint, 8));
  const range = async () => {
    const px = await usdOf(dep.weth, 10n ** 18n);
    return [(px * 0.9).toFixed(2), (px * 1.1).toFixed(2)] as const;
  };
  const lpRows = (s: VenueSnapshot) => s.positions.filter((p) => p.detail.lp === true);
  const gross = (s: VenueSnapshot) => s.positions.filter((p) => p.asset !== "USDC").reduce((x, p) => x + p.usd, 0);

  it("adds and removes liquidity through every gate; the snapshot shows the range; remove stays open under the kill switch", async () => {
    const [lo, hi] = await range();
    const before = await adapter.snapshot();
    const risk = await adapter.risk(lp("lp-add", "1000", lo, hi), ctx);
    assert.equal(risk.pass, true, risk.detail);
    assert.ok((risk.exposureDeltaUsd ?? 0) > 300 && (risk.exposureDeltaUsd ?? 0) < 700, "the USDC leg can turn into ETH inside the range");
    const add = await pipeline().execute(lp("lp-add", "1000", lo, hi), ctx);
    assert.equal(add.status, "executed", JSON.stringify(add.gates));
    assert.equal(add.gates.map((g) => g.n).join(","), "1,2,3,4,5,6,7,8");
    const after = await adapter.snapshot();
    assert.equal(after.error, undefined);
    const rows = lpRows(after);
    assert.deepEqual(rows.map((p) => p.asset).sort(), ["USDC", "WETH"]);
    assert.equal(rows[0].detail.inRange, true);
    assert.equal(rows[0].detail.liquidity, add.fill?.liquidity, "liquidity read from PoolManager storage equals the add");
    const value = rows.reduce((s, p) => s + p.usd, 0);
    assert.ok(Math.abs(value - 1000) < 5, `position worth ${value}`);
    assert.ok(Math.abs(gross(after) - gross(before)) < 1, "moving held WETH into the pool leaves gross exposure unchanged");

    await ownerTx(dep.registry, registryJson as Abi, "setPaused", [dep.account, true]);
    assert.match((await adapter.policy(lp("lp-add", "100", lo, hi), ctx)).detail, /kill switch/);
    const rm = await pipeline().execute(lp("lp-remove", String(Math.ceil(value)), String(rows[0].detail.lowerPx), String(rows[0].detail.upperPx)), ctx);
    assert.equal(rm.status, "executed", JSON.stringify(rm.gates));
    assert.equal(lpRows(await adapter.snapshot()).length, 0);
  });

  it("previews an LP add of exactly the per-trade cap, which the hook values with amounts rounded up", async () => {
    const [lo, hi] = await range();
    const r = await pipeline().preview(lp("lp-add", String(mandate.venues["uniswap-v4"]!.max_trade_usd), lo, hi), ctx);
    assert.equal(r.status, "previewed", JSON.stringify(r.gates));
  });

  it("rejects an LP pair outside the mandate at gate 3", async () => {
    const r = await pipeline().preview(lp("lp-add", "500", "50000", "70000", ["USDC", "WBTC"]), ctx);
    assert.equal(r.status, "rejected");
    const failed = r.gates.find((g) => !g.pass)!;
    assert.equal(failed.n, 3);
    assert.match(failed.detail, /not in the mandate/);
  });

  it("fails closed on an LP add while the pool price is off the oracle", async () => {
    const [lo, hi] = await range();
    const feed = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)", "function setPrice(int256)"]);
    const [, answer] = await publicClient.readContract({ address: dep.wethFeed, abi: feed, functionName: "latestRoundData" });
    await ownerTx(dep.wethFeed, feed, "setPrice", [(answer * 102n) / 100n]);
    const r = await adapter.risk(lp("lp-add", "1000", lo, hi), ctx);
    assert.equal(r.pass, false);
    assert.match(r.detail, /bps from the oracle/);
  });

  it("reverts in the hook when a stolen session key adds liquidity directly, owning the position itself", async () => {
    const routerAbi = parseAbi(["function addLiquidity((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, int24 tickLower, int24 tickUpper, uint128 liquidity, uint128 amount0Max, uint128 amount1Max, uint256 deadline) returns (int128, int128)"]);
    const px = await usdOf(dep.weth, 10n ** 18n);
    const tick = Math.round(Math.log(1e12 / px) / Math.log(1.0001) / 10) * 10;
    const max = 2n ** 128n - 1n;
    const data = encodeFunctionData({ abi: routerAbi, functionName: "addLiquidity", args: [dep.ethPool, tick - 600, tick + 600, 10n ** 12n, max, max, 2n ** 64n] });
    const hash = await sessionWallet.sendTransaction({ to: lpRouter, data, gas: 2_000_000n });
    assert.equal((await publicClient.waitForTransactionReceipt({ hash })).status, "reverted");
    const err = await publicClient.call({ account: SESSION, to: lpRouter, data }).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof BaseError, "the direct add must revert");
    const raw = (err.walk((e) => typeof (e as { data?: unknown }).data === "string") as unknown as { data: Hex }).data;
    const wrapped = decodeErrorResult({ abi: parseAbi(["error WrappedError(address target, bytes4 selector, bytes reason, bytes details)"]), data: raw });
    assert.ok(isAddressEqual(wrapped.args[0], dep.hook), "PoolManager reports the guard hook as the reverting target");
    assert.deepEqual(decodeRevert(err), { name: "AgentNotActive", layer: "on-chain hook", reason: `no active mandate for ${SESSION.address}` });
  });
});

describe("uniswap-v4 token and pool discovery (fake chain, no code per asset)", () => {
  const dep = JSON.parse(readFileSync(new URL("../../deployments/31337.json", import.meta.url), "utf8")) as Deployment;
  const DAI: Address = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  const ODD: Address = "0x00000000000000000000000000000000000000dd";
  const key = (a: Address, b: Address, hooks: Address = dep.hook) => ({ currency0: a, currency1: b, fee: 100, tickSpacing: 1, hooks });
  const meta: Record<string, [string, number]> = { [dep.usdc.toLowerCase()]: ["USDC", 6], [dep.weth.toLowerCase()]: ["WETH", 18], [dep.wbtc.toLowerCase()]: ["WBTC", 8], [DAI.toLowerCase()]: ["DAI", 18], [ODD.toLowerCase()]: ["<b>ODD</b>", 18] };
  let spent = 0n;
  let maxDailyUsd = 10n ** 14n;
  const client = {
    readContract: async ({ address, functionName, args = [] }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      const m = meta[address.toLowerCase()];
      switch (functionName) {
        case "symbol": return m[0];
        case "decimals": return m[1];
        case "mandateOf": return { active: true, paused: false, policyVersion: 8n, maxTradeUsd: 10n ** 14n, maxOracleDeviationBps: 50, maxSlippageBps: 30, mandateHash: hash, maxDailyUsd };
        case "spentToday": return spent;
        case "globalPaused": return false;
        case "isPairAllowed": return true;
        // $1 per whole token, so the notional shows which decimals the adapter used
        case "usdValue": return ((args[1] as bigint) * 10n ** 8n) / 10n ** BigInt(meta[(args[0] as string).toLowerCase()][1]);
        case "balanceOf": case "allowance": return 10n ** 30n;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
  } as unknown as PublicClient;
  const make = (pools: unknown[], o: { liquidityRouter?: Address; via?: "direct" } = {}) =>
    createUniswapV4Adapter({
      publicClient: client as never, sessionWallet: { account: { address: SESSION.address } } as unknown as WalletClient as never,
      account: dep.account, deployment: { ...dep, pools, liquidityRouter: o.liquidityRouter } as Deployment, executeVia: o.via ?? "agent-account", serial: (fn) => fn(),
    });
  const withDai = { ...mandate, venues: { ...mandate.venues, "uniswap-v4": { ...mandate.venues["uniswap-v4"]!, pairs: [["USDC", "WETH"], ["DAI", "USDC"]] as [string, string][] } } };
  const ctx: ActorContext = { actor: "test", env: "live", clock: { now: () => 0 }, mandate: withDai, mandateHash: hash };
  const swap = (tokenIn: string, tokenOut: string, amountIn = "1.5") => ({ venue: "uniswap-v4" as const, type: "swap" as const, tokenIn, tokenOut, amountIn });

  it("trades a pair added by config only: a pool key in the deployment and the pair in the mandate", async () => {
    const a = make([key(DAI, dep.usdc)]);
    const pol = await a.policy(swap("DAI", "USDC"), ctx);
    assert.equal(pol.pass, true, pol.detail);
    const r = await a.risk(swap("DAI", "USDC"), ctx);
    assert.equal(r.pass, true, r.detail);
    assert.equal(r.usdNotional, 1.5, "18 decimals read from the token");
    assert.match((await a.risk(swap("USDC", "DAI", "1.0000001"), ctx)).detail, /USDC has 6 decimals/);
  });
  it("ignores a pool without the guard hook and refuses a symbol two pool tokens share", async () => {
    assert.match((await make([key(DAI, dep.usdc, "0x0000000000000000000000000000000000000000")]).policy(swap("DAI", "USDC"), ctx)).detail, /unknown token DAI/);
    meta[ODD.toLowerCase()][0] = "DAI";
    assert.match((await make([key(DAI, dep.usdc), key(ODD, dep.usdc)]).policy(swap("DAI", "USDC"), ctx)).detail, /DAI matches 2 pool tokens/);
    meta[ODD.toLowerCase()][0] = "<b>ODD</b>";
  });
  it("snapshots every pool token, labelling odd symbols by address", async () => {
    const s = await make([key(DAI, dep.usdc), key(ODD, dep.weth)]).snapshot();
    assert.equal(s.error, undefined);
    assert.deepEqual(s.positions.map((p) => p.asset).sort(), [ODD, "DAI", "USDC", "WBTC", "WETH"].sort());
  });

  describe("LP gates and on-chain caps", () => {
    const LIQUIDITY_ROUTER: Address = "0x00000000000000000000000000000000000000a1";
    const lp = (pair: [string, string], lowerPx: string, upperPx: string) => ({ venue: "uniswap-v4" as const, type: "lp-add" as const, pair, lowerPx, upperPx, amountUsd: "100" });

    it("keeps LP simulation-only on a deployment without a liquidity router", async () => {
      assert.match((await make([]).policy(lp(["USDC", "WETH"], "0.9", "1.1"), ctx)).detail, /simulation-only/);
    });
    it("pins the position to the account: LP needs execution through the agent account", async () => {
      const direct = make([], { liquidityRouter: LIQUIDITY_ROUTER, via: "direct" });
      assert.match((await direct.policy(lp(["USDC", "WETH"], "0.9", "1.1"), ctx)).detail, /agent account/);
    });
    it("checks the LP pair against the mandate and the range against the oracle price", async () => {
      const a = make([key(DAI, dep.usdc)], { liquidityRouter: LIQUIDITY_ROUTER });
      const ok = await a.policy(lp(["DAI", "USDC"], "0.9", "1.1"), ctx);
      assert.equal(ok.pass, true, ok.detail);
      assert.match((await a.policy(lp(["DAI", "USDC"], "1.5", "2"), ctx)).detail, /does not contain the oracle price/);
      assert.match((await a.policy(lp(["USDC", "WBTC"], "0.9", "1.1"), ctx)).detail, /not in the mandate/);
      assert.match((await a.policy(lp(["DAI", "USDC"], "1.1", "0.9"), ctx)).detail, /lowerPx < upperPx/);
    });
    it("reports a swap's exposure change: into a stablecoin is an exit", async () => {
      const a = make([key(DAI, dep.usdc)]);
      assert.equal((await a.risk(swap("USDC", "WETH"), ctx)).exposureDeltaUsd, 1.5);
      assert.equal((await a.risk(swap("WETH", "USDC"), ctx)).exposureDeltaUsd, -1.5);
      assert.equal((await a.risk(swap("DAI", "USDC"), ctx)).exposureDeltaUsd, 0);
    });
    it("refuses a swap the on-chain daily cap would revert", async () => {
      [spent, maxDailyUsd] = [10n ** 8n, 2n * 10n ** 8n];
      try {
        const r = await make([]).risk(swap("USDC", "WETH"), ctx);
        assert.equal(r.pass, false);
        assert.match(r.detail, /daily cap/);
      } finally {
        [spent, maxDailyUsd] = [0n, 10n ** 14n];
      }
    });
  });
});
