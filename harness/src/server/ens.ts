// Mirrors the on-chain registry into ENS text records: the harness.* keys plus ENSIP-26 agent-context and
// agent-endpoint[mcp]. The registry stays the source of truth; ENS is the public, resolvable copy.
import { createPublicClient, createWalletClient, http, namehash, parseAbi, zeroAddress, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { abis, makeQueue, onchainMandate, ownerSerial } from "./chain.ts";
import { config } from "./config.ts";
import { record } from "./feed.ts";

// Same address on every network ENS is deployed to.
const ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e" as const;

const node = namehash(config.ens.name);
// viem's defaults (10 s, 3 retries) let a hung ENS RPC hold /api/state for about 40 s.
const ensClient = createPublicClient({ transport: http(config.ens.rpcUrl, { timeout: 3000, retryCount: 1 }) });
const d = config.deployment;
const m = config.mandate;

let resolver: Address | undefined;
async function getResolver(): Promise<Address> {
  if (resolver) return resolver;
  if (config.ens.resolver) return (resolver = config.ens.resolver);
  // The local resolver lives on the fork, so it only counts when ENS is read from the fork too.
  if (d.localResolver && d.localResolver !== zeroAddress && config.ens.rpcUrl === config.rpcUrl) return (resolver = d.localResolver);
  const r = await ensClient.readContract({ address: ENS_REGISTRY, abi: parseAbi(["function resolver(bytes32) view returns (address)"]), functionName: "resolver", args: [node] });
  if (r === zeroAddress) throw new Error(`${config.ens.name} has no resolver set`);
  return (resolver = r);
}

function limits(): string {
  const v = m.venues;
  return [
    v["uniswap-v4"] && `uniswap-v4 pairs ${v["uniswap-v4"].pairs.map((p) => p.join("/")).join(",")} max ${v["uniswap-v4"].max_trade_usd} USD`,
    v["aave-v3"] && `aave-v3 min HF ${v["aave-v3"].min_health_factor} max borrow ${v["aave-v3"].max_borrow_usd} USD`,
    v["aave-v4"] && `aave-v4 min HF ${v["aave-v4"].min_health_factor} max borrow ${v["aave-v4"].max_borrow_usd} USD`,
    v.hyperliquid && `hyperliquid ${v.hyperliquid.markets.join(",")} max ${v.hyperliquid.max_leverage}x band ${v.hyperliquid.price_band_bps} bps`,
    `drawdown breaker ${m.portfolio.max_drawdown_24h_pct}%`,
  ].filter(Boolean).join("; ");
}

/** Pure: the records ENS should hold for this on-chain state. */
export function desiredRecords(onchain: { policyVersion: bigint; status: string }): Record<string, string> {
  const registry = `eip155:${d.chainId}:${d.registry}`;
  const records: Record<string, string> = {
    "harness.mandate.hash": config.mandateHash,
    "harness.registry": registry,
    "harness.account": d.account,
    "harness.policy.version": String(onchain.policyVersion),
    "harness.limits": limits(),
    "harness.status": onchain.status,
    "agent-context": JSON.stringify({ mandate_hash: config.mandateHash, version: m.version, valid_until: m.expires, registry, account: d.account, status: onchain.status }),
  };
  if (config.publicUrl) records["agent-endpoint[mcp]"] = new URL("/mcp", config.publicUrl).toString();
  return records;
}

const KEYS = Object.keys(desiredRecords({ policyVersion: 0n, status: "" }));

export async function readRecords(): Promise<Record<string, string>> {
  const address = await getResolver();
  const values = await Promise.all(KEYS.map((key) => ensClient.readContract({ address, abi: abis.resolver, functionName: "text", args: [node, key] }) as Promise<string>));
  return Object.fromEntries(KEYS.map((k, i) => [k, values[i]]));
}

// When ENS lives on the fork and shares the owner key, it must share the owner's send queue too.
const ensSend = config.ens.rpcUrl === config.rpcUrl && config.ens.key === config.ownerKey ? ownerSerial : makeQueue();
const syncQueue = makeQueue();

export function syncEns(): Promise<string[]> {
  return syncQueue(doSync);
}

async function doSync(): Promise<string[]> {
  const key = config.ens.key;
  if (!key) return [];
  const [current, onchain, address, chainId] = await Promise.all([readRecords(), onchainMandate(), getResolver(), ensClient.getChainId()]);
  const desired = desiredRecords(onchain);
  const chain = { id: chainId, name: "ens", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [config.ens.rpcUrl] } } };
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(config.ens.rpcUrl) });
  const changed = KEYS.filter((k) => current[k] !== desired[k]);
  for (const k of changed) {
    await ensSend(async () => {
      const hash = await wallet.writeContract({ address, abi: abis.resolver, functionName: "setText", args: [node, k, desired[k]] });
      await ensClient.waitForTransactionReceipt({ hash });
    });
  }
  if (changed.length) record({ actor: "ens-sync", kind: "admin", status: "info", summary: `ENS ${config.ens.name} updated`, reason: changed.map((k) => `${k}=${desired[k]}`).join("; ") });
  return changed;
}

export function startEnsSync(intervalMs = 30_000) {
  const tick = () => syncEns().catch((e: Error) => console.error("[ens] sync failed:", e.message));
  void tick();
  setInterval(tick, intervalMs).unref();
}
