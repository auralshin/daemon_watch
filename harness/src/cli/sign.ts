// mandate sign: the owner's EIP-712 signature over mandate.json (core/mandate.ts), written next to it as
// mandate.sig.json. It binds the file's hash, version and expiry to one chain, one agent account and one registry.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadMandate, mandateSigPath, signMandate, type LimitsFor } from "../core/mandate.ts";
import { registerSecrets } from "../security/secrets.ts";
import type { Config, Paths } from "../host/home.ts";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Chain, account and registry come from the flags, else from the configured deployment. */
export async function signHomeMandate(p: Paths, c: Config, o: { key: string | undefined; chainId?: string; account?: string; registry?: string; limitsFor?: LimitsFor }) {
  const dep = c.evm && existsSync(c.evm.deployment) ? (JSON.parse(readFileSync(c.evm.deployment, "utf8")) as { chainId?: unknown; account?: unknown; registry?: unknown }) : {};
  const chainId = o.chainId !== undefined ? Number(o.chainId) : dep.chainId;
  const account = o.account ?? dep.account;
  const registry = o.registry ?? dep.registry;
  if (!(Number.isSafeInteger(chainId) && (chainId as number) > 0) || ![account, registry].every((a) => typeof a === "string" && ADDRESS.test(a)))
    throw new Error("mandate sign needs the chain, the agent account and the registry: configure evm (mandate fork up), or pass --chain-id N --account 0x… --registry 0x…");
  if (!o.key || !/^0x[0-9a-fA-F]{64}$/.test(o.key)) throw new Error("no owner key: mandate keys set evm ownerKey, or set OWNER_PRIVATE_KEY (0x-prefixed 32-byte hex)");
  registerSecrets([o.key]);
  const { mandate, hash } = loadMandate(p.mandate, o.limitsFor);
  const sig = await signMandate({ mandateHash: hash, mandate, chainId: chainId as number, account: account as Address, registry: registry as Address, owner: privateKeyToAccount(o.key as Hex) });
  const path = mandateSigPath(p.mandate);
  writeFileSync(path, `${JSON.stringify(sig, null, 2)}\n`);
  return { signer: sig.signer, chainId: sig.chainId, account: sig.account, registry: sig.registry, path, mandateHash: hash };
}
