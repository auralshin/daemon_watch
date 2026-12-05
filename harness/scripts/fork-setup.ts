// Prepares a mainnet anvil fork: funds the deployer with real tokens, reads live Aave prices, deploys our
// contracts with forge, then writes the harness deployment file and exports ABIs.
// Env: ANVIL_URL, OWNER_PRIVATE_KEY, AGENT_SESSION_KEY. Optional: DEPLOYMENT_OUT (defaults to deployments/<chainId>.json),
// and for Deploy.s.sol TIMELOCK_DELAY (seconds a mandate-widening registry change waits; 0, the default, is off, and with
// a delay the kill switch's resume needs queue then execute) and MAX_ORACLE_AGE.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createTestClient, encodeAbiParameters, http, keccak256, parseAbi, parseEther, publicActions, walletActions, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadMandate, mandateSigPath, signMandate } from "../src/core/mandate.ts";
import { exportAbis } from "./export-abi.ts";

const MAINNET = {
  poolManager: "0x000000000004444c5dc75cB358380D2e3dE08A90",
  weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  wbtc: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
  aaveV3Pool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
  aaveV4Spoke: "0x94e7A5dCbE816e498b89aB752661904E2F56c485",
} as const satisfies Record<string, Address>;
/** Aave v4 Main Spoke reserve ids, checked against getReserve below. */
const V4_RESERVES = { WETH: 0n, WBTC: 3n, USDC: 7n } as const;

const env = process.env;
const url = env.ANVIL_URL ?? "http://127.0.0.1:8545";
const owner = privateKeyToAccount(must("OWNER_PRIVATE_KEY") as Hex);
const session = privateKeyToAccount(must("AGENT_SESSION_KEY") as Hex);
const client = createTestClient({ mode: "anvil", transport: http(url) }).extend(publicActions).extend(walletActions);

function must(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

const chainId = await client.getChainId();
if (chainId !== 31337) throw new Error(`refusing to run against chain ${chainId}: fork-setup only touches a local 31337 fork`);
const chain = { id: chainId, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } };

// Well-known anvil keys carry EIP-7702 sweeper delegations on mainnet; clear them on the fork.
for (const a of [owner.address, session.address]) await client.setCode({ address: a, bytecode: "0x" });
await client.setBalance({ address: owner.address, value: parseEther("100000") });
await client.setBalance({ address: session.address, value: parseEther("100") });

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function deposit() payable"]);
await client.waitForTransactionReceipt({
  hash: await client.writeContract({ account: owner, chain, address: MAINNET.weth, abi: erc20, functionName: "deposit", value: parseEther("20000") }),
});
// Balance mapping slots: FiatTokenV2 (USDC) 9, WBTC 0. USDC keeps its blacklist flag in the top bit, so stay below it.
const slot = (holder: Address, n: bigint) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, n]));
const word = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}` as Hex;
await client.setStorageAt({ address: MAINNET.usdc, index: slot(owner.address, 9n), value: word(1_000_000_000n * 10n ** 6n) });
await client.setStorageAt({ address: MAINNET.wbtc, index: slot(owner.address, 0n), value: word(10_000n * 10n ** 8n) });
for (const [sym, token, min] of [["WETH", MAINNET.weth, parseEther("20000")], ["USDC", MAINNET.usdc, 1n], ["WBTC", MAINNET.wbtc, 1n]] as const) {
  const b = await client.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [owner.address] });
  if (b < min) throw new Error(`funding ${sym} failed: balance ${b}`);
}

// Live prices from the Aave v3 oracle, so our pool and demo feeds start where Aave is.
const aave = parseAbi([
  "function ADDRESSES_PROVIDER() view returns (address)",
  "function getPriceOracle() view returns (address)",
  "function BASE_CURRENCY_UNIT() view returns (uint256)",
  "function getAssetPrice(address) view returns (uint256)",
  "function getReserve(uint256) view returns ((address underlying, address hub, uint16 assetId, uint8 decimals, uint24 collateralRisk, uint8 flags, uint32 dynamicConfigKey))",
]);
const provider = await client.readContract({ address: MAINNET.aaveV3Pool, abi: aave, functionName: "ADDRESSES_PROVIDER" });
const oracle = await client.readContract({ address: provider, abi: aave, functionName: "getPriceOracle" });
const unit = await client.readContract({ address: oracle, abi: aave, functionName: "BASE_CURRENCY_UNIT" });
if (unit !== 10n ** 8n) throw new Error(`Aave v3 oracle base unit is ${unit}, expected 1e8`);
const ethUsd8 = await client.readContract({ address: oracle, abi: aave, functionName: "getAssetPrice", args: [MAINNET.weth] });
const btcUsd8 = await client.readContract({ address: oracle, abi: aave, functionName: "getAssetPrice", args: [MAINNET.wbtc] });
const tokenOf = { WETH: MAINNET.weth, WBTC: MAINNET.wbtc, USDC: MAINNET.usdc } as const;
for (const [sym, id] of Object.entries(V4_RESERVES) as [keyof typeof V4_RESERVES, bigint][]) {
  const r = await client.readContract({ address: MAINNET.aaveV4Spoke, abi: aave, functionName: "getReserve", args: [id] });
  if (r.underlying.toLowerCase() !== tokenOf[sym].toLowerCase()) throw new Error(`Aave v4 reserve ${id} is ${r.underlying}, expected ${sym}`);
}

const harness = new URL("../", import.meta.url);
const contracts = new URL("../../contracts/", import.meta.url);
const mandateHash = keccak256(readFileSync(new URL("mandate.json", harness)));
console.error(`fork ${url}: ETH $${Number(ethUsd8) / 1e8}, BTC $${Number(btcUsd8) / 1e8}, mandate ${mandateHash}`);

execFileSync("forge", ["script", "script/Deploy.s.sol", "--rpc-url", url, "--broadcast", "--slow"], {
  cwd: fileURLToPath(contracts),
  stdio: ["ignore", "ignore", "inherit"],
  env: {
    ...env,
    PRIVATE_KEY: must("OWNER_PRIVATE_KEY"),
    AGENT_SESSION_ADDRESS: session.address,
    MANDATE_HASH: mandateHash,
    FORK: "true",
    POOL_MANAGER: MAINNET.poolManager,
    WETH: MAINNET.weth,
    USDC: MAINNET.usdc,
    WBTC: MAINNET.wbtc,
    AAVE_V3_POOL: MAINNET.aaveV3Pool,
    AAVE_V4_SPOKE: MAINNET.aaveV4Spoke,
    AAVE_V4_RESERVES: Object.entries(V4_RESERVES).map(([sym, id]) => `${sym}:${id}`).join(","),
    ETH_USD_8: ethUsd8.toString(),
    BTC_USD_8: btcUsd8.toString(),
    DEPLOY_LOCAL_RESOLVER: "true",
  },
});

// forge writes a file other deployers share; copy it out at once.
const deployment = readFileSync(new URL(`deployments/${chainId}.json`, contracts), "utf8");
const d = JSON.parse(deployment) as { registry?: Address; account?: Address; liquidityRouter?: Address };
if (!d.registry || !d.account || !d.liquidityRouter) throw new Error("the deployment has no registry, account or liquidityRouter: contracts/out is stale; run forge build in contracts/");
const out = env.DEPLOYMENT_OUT ?? fileURLToPath(new URL(`deployments/${chainId}.json`, harness));
writeFileSync(out, deployment);
// The fork's owner signs the repo's demo mandate for this deployment. With DEPLOYMENT_OUT the mandate lives elsewhere (mandate sign).
if (!env.DEPLOYMENT_OUT) {
  const mandateFile = new URL("mandate.json", harness);
  const signed = loadMandate(mandateFile);
  writeFileSync(mandateSigPath(mandateFile), `${JSON.stringify(await signMandate({ mandateHash: signed.hash, mandate: signed.mandate, chainId, account: d.account, registry: d.registry, owner }), null, 2)}\n`);
}
const n = exportAbis();
// The caps the guard contracts enforce whatever the harness does: the daily spend epoch and the timelock.
const registryAbi = parseAbi([
  "function delay() view returns (uint256)",
  "function mandateOf(address) view returns (bool, bool, uint64, uint256, uint16, uint16, bytes32, uint256)",
]);
const delay = await client.readContract({ address: d.registry, abi: registryAbi, functionName: "delay" });
const onchain = await client.readContract({ address: d.registry, abi: registryAbi, functionName: "mandateOf", args: [d.account] });
console.error(`deployed; wrote ${out} and exported ${n} ABIs; liquidity router ${d.liquidityRouter}, daily cap $${Number(onchain[7]) / 1e8}, timelock ${delay === 0n ? "off" : `${delay}s`}`);
