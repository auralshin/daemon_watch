// Turns a revert into a mandate-level reason and names the layer that stopped it. Pure: no env, no clients.
import { readdirSync, readFileSync } from "node:fs";
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, formatUnits, parseAbi, type Abi, type Hex } from "viem";

type AbiError = Extract<Abi[number], { type: "error" }>;

export type Revert = { name: string; layer: string; reason: string };

const LAYER: Record<string, string> = {
  GuardHook: "on-chain hook",
  MandateRegistry: "registry",
  GuardedRouter: "router",
  AgentAccount: "smart account",
  HealthFactorCheck: "on-chain health-factor check",
};

// Every exported ABI, so a contract added to abi/ is decoded without code changes.
const dir = new URL("../../abi/", import.meta.url);
const owner = new Map<string, string>();
const errors: AbiError[] = [...parseAbi(["error WrappedError(address target, bytes4 selector, bytes reason, bytes details)"])];
for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const contract = f.slice(0, -5);
  for (const e of (JSON.parse(readFileSync(new URL(f, dir), "utf8")) as Abi).filter((x): x is AbiError => x.type === "error")) {
    if (owner.has(e.name)) continue;
    owner.set(e.name, contract);
    errors.push(e);
  }
}

const usd = (v: unknown) => `$${Number(formatUnits(v as bigint, 8)).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

function explain(name: string, args: readonly unknown[]): string {
  switch (name) {
    case "RecipientNotAgent": return `recipient ${args[0]} is not the agent's own account ${args[1]}`;
    case "TradeTooLarge": return `trade is ${usd(args[0])}, mandate allows at most ${usd(args[1])}`;
    case "PairNotAllowed": return `pair ${args[0]} -> ${args[1]} is not in the mandate`;
    case "AgentPaused": return "kill switch is on: agent is paused in the registry";
    case "GlobalPause": return "global kill switch is on";
    case "AgentNotActive": return `no active mandate for ${args[0]}`;
    case "PriceTooFarFromOracle": return `fill is ${args[0]} bps worse than the oracle price, mandate allows ${args[1]} bps`;
    case "RouterNotAllowed": return `caller ${args[0]} is not the allow-listed router`;
    case "ExactInputOnly": return "only exact-input swaps are allowed";
    case "StaleOracle": return `oracle price for ${args[0]} is stale, failing closed`;
    case "NoFeed": return `no oracle feed for ${args[0]}`;
    case "WrongHook": return `pool hook ${args[0]} is not the guard hook (unguarded pool)`;
    case "TooLittleReceived": return `would receive ${args[0]}, below minimum ${args[1]}`;
    case "DeadlinePassed": return "deadline passed";
    case "NotAllowed": return "the session key is not allowed to make this call";
    case "NotSelf": return `call argument ${args[0]} must be the agent's own account (destinations are pinned)`;
    case "NotInSet": return `call argument ${args[0]} is not on the account's allow-list`;
    case "AccountPaused": return "kill switch is on: the account blocks risk-increasing calls";
    case "HealthFactorBelowFloor": return `health factor would be ${Number(formatUnits(args[0] as bigint, 18)).toFixed(3)}, floor is ${Number(formatUnits(args[1] as bigint, 18)).toFixed(2)}`;
    default: return args.length ? `${name}(${args.map(String).join(", ")})` : name;
  }
}

function decodeData(data: Hex): Revert {
  try {
    const e = decodeErrorResult({ abi: errors, data });
    if (e.errorName === "WrappedError") {
      const inner = decodeData((e.args ?? [])[2] as Hex);
      // Registry errors only surface through the hook, so the hook is the layer that stopped it.
      return inner.layer === LAYER.MandateRegistry ? { ...inner, layer: LAYER.GuardHook } : inner;
    }
    const contract = owner.get(e.errorName) ?? "chain";
    return { name: e.errorName, layer: LAYER[contract] ?? contract, reason: explain(e.errorName, e.args ?? []) };
  } catch {
    return { name: "Unknown", layer: "chain", reason: `unrecognised revert ${data.slice(0, 10)}` };
  }
}

/** Turn a viem call error into a mandate-level reason. */
export function decodeRevert(err: unknown): Revert {
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (reverted?.raw) return decodeData(reverted.raw);
    if (reverted?.reason) return { name: "Error", layer: "chain", reason: reverted.reason };
    const withData = err.walk((e) => typeof (e as { data?: unknown }).data === "string") as { data?: Hex } | null;
    if (withData?.data && withData.data.length >= 10) return decodeData(withData.data);
    return { name: "Error", layer: "chain", reason: err.shortMessage };
  }
  return { name: "Error", layer: "chain", reason: String(err) };
}

/** Raw revert data, e.g. from an eth_simulateV1 result. */
export function decodeRevertData(data: Hex): Revert {
  return data.length >= 10 ? decodeData(data) : { name: "Error", layer: "chain", reason: "reverted without a reason" };
}
