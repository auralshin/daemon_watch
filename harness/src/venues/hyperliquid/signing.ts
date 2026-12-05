// L1 action signing: keccak(msgpack(action) || nonce || vault || expiresAfter), signed as an EIP-712
// "Agent" on chain 1337 with source "a" (mainnet) or "b" (testnet). Reproduces the Python SDK vectors.
import { concat, hexToBytes, keccak256, type Hex } from "viem";
import type { LocalAccount } from "viem/accounts";
import { msgpack, type Packable } from "./msgpack.ts";

export type Network = "mainnet" | "testnet";
export type Signature = { r: Hex; s: Hex; v: number };

function u64(n: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
}

export function l1Hash(action: Packable, nonce: number, vault: Hex | null = null, expiresAfter?: number): Hex {
  const parts = [msgpack(action), u64(nonce), vault ? concat([Uint8Array.of(1), hexToBytes(vault.toLowerCase() as Hex)]) : Uint8Array.of(0)];
  if (expiresAfter !== undefined) parts.push(Uint8Array.of(0), u64(expiresAfter));
  return keccak256(concat(parts));
}

export async function signL1(
  account: LocalAccount,
  action: Packable,
  opts: { nonce: number; network: Network; vault?: Hex | null; expiresAfter?: number },
): Promise<Signature> {
  const sig = await account.signTypedData({
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: opts.network === "mainnet" ? "a" : "b", connectionId: l1Hash(action, opts.nonce, opts.vault ?? null, opts.expiresAfter) },
  });
  return { r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130, 132), 16) };
}

/** Client order id: 16 bytes of the hash of the order without its cloid, at that nonce. Unique per nonce, so two equal orders never collide. */
export function cloidFor(actionWithoutCloid: Packable, nonce: number): Hex {
  return l1Hash(actionWithoutCloid, nonce).slice(0, 34) as Hex;
}
