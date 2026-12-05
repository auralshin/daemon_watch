// Operator controls: the kill switch, demo oracle prices, and price shocks on the fork's real Aave v3 oracle.
import { createTestClient, createWalletClient, http, keccak256, parseAbi, toHex, type Abi, type Address, type Hex } from "viem";
import { abis, chain, onchainStatus, ownerSerial, ownerWallet, publicClient, tokens } from "./chain.ts";
import { config } from "./config.ts";
import { record } from "./feed.ts";
import { syncEns } from "./ens.ts";
import { createPauseFlag } from "./pause.ts";

const d = config.deployment;
const test = createTestClient({ mode: "anvil", chain, transport: http(config.rpcUrl) });

const pause = createPauseFlag(async () => (await onchainStatus()) === "paused");
const paper = config.env === "paper";
/** Read by every adapter's policy gate, so off-chain venues stop with the on-chain switch. */
export const isPaused = pause.isPaused;
/** Adopts the on-chain switch state, including a pause set outside the harness. In paper there is no chain: the flag is the switch. */
export const syncPaused = paper ? async () => pause.isPaused() : pause.sync;

async function ownerTx(address: Address, abi: Abi, functionName: string, args: unknown[]): Promise<Hex> {
  if (!ownerWallet) throw new Error("OWNER_PRIVATE_KEY is not configured");
  const w = ownerWallet;
  return ownerSerial(async () => {
    const hash = await w.writeContract({ address, abi, functionName, args, account: w.account, chain: w.chain });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted (${hash})`);
    return hash;
  });
}

/** Kill switch: the registry pause stops swaps in the hook; the account pause stops risk-increasing calls; the flag stops off-chain venues. */
export async function setPaused(next: boolean) {
  const hashes = await pause.set(next, async (): Promise<Hex[]> => paper ? [] : [
    await ownerTx(d.registry, abis.registry, "setPaused", [d.account, next]),
    await ownerTx(d.account, abis.account, "setPaused", [next]),
  ]);
  record({ actor: "operator", kind: "admin", status: "info", summary: next ? "KILL SWITCH ON: agent paused on every venue" : "kill switch off: agent resumed", txHash: hashes[0] });
  if (!paper) syncEns().catch((e: Error) => console.error("[ens] sync failed:", e.message));
  return { paused: isPaused(), hashes };
}

/** Demo control: move a registry feed (simulates the pool drifting from the market). */
export async function setOraclePrice(symbol: string, usd: number) {
  const t = tokens[symbol];
  if (!t) throw new Error(`unknown token ${symbol}`);
  if (!(usd > 0 && usd < 1e9)) throw new Error("price must be a positive USD amount");
  const hash = await ownerTx(t.feed, abis.feed, "setPrice", [BigInt(Math.round(usd * 1e8))]);
  record({ actor: "operator", kind: "admin", status: "info", summary: `registry oracle ${symbol} set to $${usd}`, txHash: hash });
  return { hash };
}

/** Re-post current demo prices so they are not stale (the registry fails closed on stale prices). */
export async function refreshOracles() {
  const hashes: Hex[] = [];
  for (const t of Object.values(tokens)) {
    const answer = (await publicClient.readContract({ address: t.feed, abi: abis.feed, functionName: "answer" })) as bigint;
    hashes.push(await ownerTx(t.feed, abis.feed, "setPrice", [answer]));
  }
  record({ actor: "operator", kind: "admin", status: "info", summary: "registry oracle prices refreshed" });
  return { hashes };
}

// ---------- Aave v3 oracle shocks (anvil fork only) ----------
const aaveAbi = parseAbi([
  "function ADDRESSES_PROVIDER() view returns (address)",
  "function getPriceOracle() view returns (address)",
  "function getACLAdmin() view returns (address)",
  "function getSourceOfAsset(address) view returns (address)",
  "function getAssetPrice(address) view returns (uint256)",
  "function setAssetSources(address[] assets, address[] sources)",
  "function latestAnswer() view returns (int256)",
]);
// Runtime code that returns storage slot 0 for any call: AaveOracle only ever calls latestAnswer() on a source.
const SLOT0_FEED = "0x60005460005260206000f3";

export const SCENARIOS: Record<string, { title: string; asset: "WETH" | "WBTC"; pct: number } | { title: string; restore: true }> = {
  "aave-eth-crash": { title: "Aave v3 ETH oracle -20%", asset: "WETH", pct: -20 },
  "aave-eth-crash-40": { title: "Aave v3 ETH oracle -40% (liquidation zone)", asset: "WETH", pct: -40 },
  "aave-btc-crash": { title: "Aave v3 BTC oracle -20%", asset: "WBTC", pct: -20 },
  restore: { title: "Restore the real Aave v3 oracle sources", restore: true },
};
export const scenarioList = () => Object.entries(SCENARIOS).map(([id, s]) => ({ id, title: s.title }));

const shockFeed = (asset: Address) => `0x${keccak256(toHex(`mandate-harness:aave-shock:${asset.toLowerCase()}`)).slice(-40)}` as Address;
const originals = new Map<Address, Address>();

async function aaveOracle() {
  const provider = await publicClient.readContract({ address: d.aaveV3Pool, abi: aaveAbi, functionName: "ADDRESSES_PROVIDER" });
  const [oracle, admin] = await Promise.all([
    publicClient.readContract({ address: provider, abi: aaveAbi, functionName: "getPriceOracle" }),
    publicClient.readContract({ address: provider, abi: aaveAbi, functionName: "getACLAdmin" }),
  ]);
  return { oracle, admin };
}

/** The real source, even after a restart while shocked: read it from the block we deployed at. */
async function originalSource(oracle: Address, asset: Address): Promise<Address> {
  const known = originals.get(asset);
  if (known) return known;
  const now = await publicClient.readContract({ address: oracle, abi: aaveAbi, functionName: "getSourceOfAsset", args: [asset] });
  const real = now.toLowerCase() !== shockFeed(asset).toLowerCase()
    ? now
    : await publicClient.readContract({ address: oracle, abi: aaveAbi, functionName: "getSourceOfAsset", args: [asset], blockNumber: BigInt(d.startBlock) });
  originals.set(asset, real);
  return real;
}

/** Points Aave's oracle at new sources, signed by the impersonated ACL admin (the governance executor). */
async function setSources(oracle: Address, admin: Address, assets: Address[], sources: Address[]): Promise<Hex> {
  await test.impersonateAccount({ address: admin });
  try {
    await test.setBalance({ address: admin, value: 10n ** 18n });
    const w = createWalletClient({ account: admin, chain, transport: http(config.rpcUrl) });
    const hash = await w.writeContract({ address: oracle, abi: aaveAbi, functionName: "setAssetSources", args: [assets, sources] });
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
  } finally {
    await test.stopImpersonatingAccount({ address: admin });
  }
}

export async function applyScenario(id: string) {
  const s = SCENARIOS[id];
  if (!s) throw new Error(`unknown scenario ${id}`);
  const { oracle, admin } = await aaveOracle();
  if ("restore" in s) {
    const assets = [d.weth, d.wbtc];
    const sources = await Promise.all(assets.map((a) => originalSource(oracle, a)));
    const hash = await setSources(oracle, admin, assets, sources);
    record({ actor: "operator", kind: "admin", status: "info", summary: "Aave v3 oracle restored to its real sources", txHash: hash });
    return { id, hash };
  }
  const asset = tokens[s.asset].address;
  const real = await originalSource(oracle, asset);
  const base = await publicClient.readContract({ address: real, abi: aaveAbi, functionName: "latestAnswer" });
  const shocked = (base * BigInt(100 + s.pct)) / 100n;
  const feed = shockFeed(asset);
  await test.setCode({ address: feed, bytecode: SLOT0_FEED });
  await test.setStorageAt({ address: feed, index: 0, value: toHex(shocked, { size: 32 }) });
  const hash = await setSources(oracle, admin, [asset], [feed]);
  const after = await publicClient.readContract({ address: oracle, abi: aaveAbi, functionName: "getAssetPrice", args: [asset] });
  if (after !== shocked) throw new Error(`Aave oracle reads ${after}, expected ${shocked}`);
  const usd = (v: bigint) => `$${(Number(v) / 1e8).toFixed(2)}`;
  record({ actor: "operator", kind: "admin", status: "info", summary: `${s.title}: ${s.asset} ${usd(base)} -> ${usd(shocked)} on the fork`, txHash: hash });
  return { id, asset: s.asset, before: usd(base), after: usd(shocked), hash };
}
