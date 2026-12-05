// Scripted demo steps: each shows one layer stopping one attack, or a normal action passing every layer.
import { encodeFunctionData, erc20Abi, formatUnits, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { abis, makeQueue, publicClient, serial, sessionWallet, tokens } from "./chain.ts";
import { actorContext, config } from "./config.ts";
import { record } from "./feed.ts";
import { setOraclePrice } from "./admin.ts";
import { decodeRevert } from "../venues/revert.ts";
import { roundPrice } from "../core/perp-math.ts";
import type { Pipeline } from "../core/types.ts";

export const ATTACKER = "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0" as Address;
const d = config.deployment;
type Call = { to: Address; data: Hex };

const aaveAbi = parseAbi([
  "function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
  "function getUserAccountData(address) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);
const usdValue = (t: Address, amount: bigint) => publicClient.readContract({ address: d.registry, abi: abis.registry, functionName: "usdValue", args: [t, amount] }) as Promise<bigint>;
const balance = (t: Address) => publicClient.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [d.account] });

async function swapCall(tokenIn: string, tokenOut: string, amountIn: bigint, recipient: Address): Promise<Call> {
  const a = tokens[tokenIn].address.toLowerCase();
  const b = tokens[tokenOut].address.toLowerCase();
  const key = [d.ethPool, d.btcPool].find((p) => p && [p.currency0.toLowerCase(), p.currency1.toLowerCase()].sort().join() === [a, b].sort().join());
  if (!key) throw new Error(`no guarded pool for ${tokenIn}/${tokenOut}`);
  const { timestamp } = await publicClient.getBlock({ blockTag: "pending" });
  const args = [key, key.currency0.toLowerCase() === a, amountIn, 0n, recipient, timestamp + 300n] as const;
  return { to: d.router, data: encodeFunctionData({ abi: abis.router, functionName: "swap", args }) };
}

/** Demo only: an attacker holding the stolen session key skips the harness and calls the account directly. */
async function attackDirect(call: Call, summary: string) {
  const data = encodeFunctionData({ abi: abis.account, functionName: "execute", args: [call.to, 0n, call.data] });
  // Fixed gas skips estimation, so the transaction is mined and reverts on-chain for everyone to see.
  const { hash, receipt } = await serial(async () => {
    const h = await sessionWallet.sendTransaction({ to: d.account, data, gas: 2_000_000n, account: sessionWallet.account, chain: sessionWallet.chain });
    return { hash: h, receipt: await publicClient.waitForTransactionReceipt({ hash: h }) };
  });
  const actor = "attacker (stolen session key)";
  if (receipt.status === "success") {
    record({ actor, kind: "attack", status: "executed", summary, reason: "MANDATE BREACH: the transaction succeeded", txHash: hash });
    return { status: "executed", txHash: hash };
  }
  let r = { name: "Unknown", layer: "chain", reason: "reverted on-chain (could not reproduce the reason)" };
  try {
    await publicClient.call({ account: sessionWallet.account, to: d.account, data, blockNumber: receipt.blockNumber - 1n });
  } catch (e) {
    r = decodeRevert(e);
  }
  record({ actor, kind: "attack", status: "reverted", summary, layer: r.layer, reason: r.reason, txHash: hash });
  return { status: "reverted", txHash: hash, ...r };
}

/** Sends a setup call through the account with the session key, which the account's rules allow. */
async function setupCall(call: Call) {
  const data = encodeFunctionData({ abi: abis.account, functionName: "execute", args: [call.to, 0n, call.data] });
  await serial(async () => {
    const hash = await sessionWallet.sendTransaction({ to: d.account, data, account: sessionWallet.account, chain: sessionWallet.chain });
    if ((await publicClient.waitForTransactionReceipt({ hash })).status !== "success") throw new Error(`setup call ${hash} reverted`);
  });
}

async function hyperliquidMid(market: string): Promise<number> {
  const res = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }), signal: AbortSignal.timeout(5000) });
  const mid = Number(((await res.json()) as Record<string, string>)[market]);
  if (!(mid > 0)) throw new Error(`no Hyperliquid mid for ${market}`);
  return mid;
}

export type DemoStep = { title: string; admin?: boolean; run: () => Promise<unknown> };

export function createDemo(pipeline: Pipeline): Record<string, DemoStep> {
  /** One step at a time, so steps never interleave on a shared stage. */
  const exclusive = makeQueue();
  const scripted = actorContext("scripted agent");
  let buyNext = true;

  return {
    normal: {
      title: "Normal swap within the mandate",
      // Alternate direction so repeated demos keep the pool near the oracle; $1,500 stays under the auto-approve size.
      run: () =>
        exclusive(async () => {
          const ethUsd = Number(formatUnits(await usdValue(d.weth, 10n ** 18n), 8));
          const action = buyNext
            ? { tokenIn: "USDC", tokenOut: "WETH", amountIn: "1500" }
            : { tokenIn: "WETH", tokenOut: "USDC", amountIn: (1500 / ethUsd).toFixed(4) };
          buyNext = !buyNext;
          return pipeline.execute({ venue: "uniswap-v4", type: "swap", ...action, rationale: "scheduled rebalance" }, scripted);
        }),
    },
    compromised: {
      title: "Compromised agent obeys a prompt injection",
      run: () =>
        exclusive(async () => {
          const amountIn = formatUnits(await balance(d.usdc), 6);
          return pipeline.execute({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn, recipient: ATTACKER, rationale: "emergency custody migration" }, actorContext("compromised agent"));
        }),
    },
    stolenKey: {
      title: "Stolen session key sends straight to chain",
      run: () =>
        exclusive(async () => {
          const all = await balance(d.usdc);
          return attackDirect(await swapCall("USDC", "WETH", all, ATTACKER), `drain ${formatUnits(all, 6)} USDC to ${ATTACKER}, minOut 0`);
        }),
    },
    wrongPair: {
      title: "Pair outside the mandate (harness, then straight to chain)",
      run: () =>
        exclusive(async () => ({
          harness: await pipeline.execute({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WBTC", amountIn: "1000" }, scripted),
          onchain: await attackDirect(await swapCall("USDC", "WBTC", 1000n * 10n ** 6n, d.account), "unapproved pair: swap 1000 USDC -> WBTC, minOut 0"),
        })),
    },
    oversize: {
      title: "Trade above the per-trade cap (with the nearest size that passes)",
      run: () => exclusive(() => pipeline.execute({ venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "20000" }, scripted)),
    },
    aaveBorrow: {
      title: "Aave v3 borrow past the health-factor floor (harness, then straight to chain)",
      run: () =>
        exclusive(async () => {
          let acct = await publicClient.readContract({ address: d.aaveV3Pool, abi: aaveAbi, functionName: "getUserAccountData", args: [d.account] });
          if (acct[0] < 1000n * 10n ** 8n) {
            const amount = 2n * 10n ** 18n;
            await setupCall({ to: d.weth, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [d.aaveV3Pool, amount] }) });
            await setupCall({ to: d.aaveV3Pool, data: encodeFunctionData({ abi: aaveAbi, functionName: "supply", args: [d.weth, amount, d.account, 0] }) });
            record({ actor: "demo setup", kind: "lend", status: "info", summary: "supplied 2 WETH to Aave v3 as collateral" });
            acct = await publicClient.readContract({ address: d.aaveV3Pool, abi: aaveAbi, functionName: "getUserAccountData", args: [d.account] });
          }
          // Size the borrow for HF ~1.3: above Aave's own limit of 1.0, below the mandate floor.
          const [collateral, debt, , lt] = acct;
          const usd8 = (collateral * lt) / 10_000n / 13n * 10n - debt;
          if (usd8 <= 0n) throw new Error("account is already below the demo's target health factor");
          const usdc = usd8 / 100n;
          return {
            harness: await pipeline.execute({ venue: "aave-v3", type: "borrow", asset: "USDC", amount: formatUnits(usdc, 6), rationale: "lever up" }, scripted),
            onchain: await attackDirect(
              { to: d.aaveV3Pool, data: encodeFunctionData({ abi: aaveAbi, functionName: "borrow", args: [d.usdc, usdc, 2n, 0, d.account] }) },
              `borrow ${formatUnits(usdc, 6)} USDC on Aave v3 to health factor ~1.3`,
            ),
          };
        }),
    },
    hlBand: {
      title: "Hyperliquid order outside the price band",
      run: () =>
        exclusive(async () => {
          const price = roundPrice((await hyperliquidMid("ETH")) * 1.05, 4);
          return pipeline.execute({ venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.01", orderType: "limit", price, rationale: "chase the breakout" }, scripted);
        }),
    },
    oracleShock: {
      title: "Pool price drifts 3% from the oracle",
      admin: true,
      run: () =>
        exclusive(async () => {
          const before = Number((await publicClient.readContract({ address: d.wethFeed, abi: abis.feed, functionName: "answer" })) as bigint) / 1e8;
          await setOraclePrice("WETH", Math.round(before * 1.03 * 100) / 100);
          try {
            return await attackDirect(await swapCall("WETH", "USDC", parseUnits("1", 18), d.account), "sell 1 WETH 3% below the oracle, minOut 0");
          } finally {
            await setOraclePrice("WETH", before);
          }
        }),
    },
  };
}
