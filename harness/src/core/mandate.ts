// The signed mandate: one human-approved file. Its keccak hash is stored on-chain and in ENS.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isAddressEqual, keccak256, parseAbi, recoverTypedDataAddress, type Address, type Hex, type LocalAccount, type PublicClient } from "viem";
import { z } from "zod";
import { VENUE_ID, type VenueId, type VenueKind } from "./types.ts";
import { safeText } from "../security/secrets.ts";

const sym = z.string().regex(/^[A-Z0-9]{2,10}$/);
const usd = z.number().positive().finite();
const bps = z.number().int().min(0).max(10_000);

// Standard venue blocks, one per kind. A plugin may extend its kind's block with its own schema.
export const SpotLimitsSchema = z.strictObject({ pairs: z.array(z.tuple([sym, sym])), max_trade_usd: usd, max_slippage_bps: bps, max_price_deviation_vs_oracle_bps: bps });
export const LendingLimitsSchema = z.strictObject({
  supply: z.array(sym),
  borrow: z.array(sym),
  min_health_factor: z.number().min(1.05).max(10),
  max_borrow_usd: usd,
  max_trade_usd: usd,
});
export const PerpLimitsSchema = z.strictObject({
  markets: z.array(sym),
  max_leverage: z.number().positive().max(50),
  max_notional_usd: usd,
  price_band_bps: bps,
  max_slippage_bps: bps,
  min_liquidation_distance_pct: z.number().min(0).max(100),
  max_open_orders: z.number().int().positive(),
  max_book_depth_share: z.number().positive().max(1),
});
export const STANDARD_LIMITS = { spot: SpotLimitsSchema, lending: LendingLimitsSchema, perp: PerpLimitsSchema } as const;
export type SpotLimits = z.infer<typeof SpotLimitsSchema>;
export type LendingLimits = z.infer<typeof LendingLimitsSchema>;
export type PerpLimits = z.infer<typeof PerpLimitsSchema>;
export type LimitsOf<K extends VenueKind> = K extends "spot" ? SpotLimits : K extends "lending" ? LendingLimits : PerpLimits;

/** The venues that ship with the harness. A mandate loaded without a registry is validated against these. */
export const BUILTIN_VENUE_KINDS: Readonly<Record<VenueId, VenueKind>> = { "uniswap-v4": "spot", "aave-v3": "lending", "aave-v4": "lending", hyperliquid: "perp" };

export const MandateSchema = z.strictObject({
  mandate_id: z.string().min(1),
  version: z.number().int().positive(),
  agent_id: z.string().min(1),
  ens_name: z.string().min(3),
  approved_by: z.array(z.string()).min(1),
  expires: z.iso.datetime(),
  portfolio: z.strictObject({
    max_drawdown_24h_pct: z.number().positive().max(100),
    max_gross_exposure_usd: usd,
    max_daily_turnover_usd: usd,
    auto_approve_below_usd: usd,
    max_actions_per_minute: z.number().int().positive(),
  }),
  // Keyed by venue id; each block is checked by its venue's limits schema in parseMandate.
  venues: z.record(z.string().regex(VENUE_ID, "venue id such as aave-v3"), z.unknown()),
});

export type VenueBlock = Record<string, unknown>;
/** Built-in blocks keep their types for the built-in adapters; a plugin venue's block is whatever its schema parsed. */
export type MandateVenues = { "uniswap-v4"?: SpotLimits; "aave-v3"?: LendingLimits; "aave-v4"?: LendingLimits; hyperliquid?: PerpLimits } & { [id: VenueId]: VenueBlock | undefined };
export type Mandate = Omit<z.infer<typeof MandateSchema>, "venues"> & { venues: MandateVenues };

/** The limits schema of an installed venue, or undefined when no such venue is installed. */
export type LimitsFor = (id: VenueId) => z.ZodType | undefined;
export const builtinLimits: LimitsFor = (id) => (Object.hasOwn(BUILTIN_VENUE_KINDS, id) ? STANDARD_LIMITS[BUILTIN_VENUE_KINDS[id]] : undefined);

/** A block for a venue that is not installed fails closed; an installed venue without a block simply cannot act. */
export function parseMandate(json: unknown, limitsFor: LimitsFor = builtinLimits): Mandate {
  // zod drops a "__proto__" key without an error; any key that is not a venue id must stop the load instead.
  const raw = (json as { venues?: unknown } | null)?.venues;
  for (const id of raw && typeof raw === "object" ? Object.keys(raw) : []) if (!VENUE_ID.test(id)) throw new Error(`mandate venues: "${id.slice(0, 40)}" is not a venue id`);
  const m = MandateSchema.parse(json);
  const venues: Record<VenueId, VenueBlock> = {};
  for (const [id, block] of Object.entries(m.venues)) {
    const schema = limitsFor(id);
    if (!schema) throw new Error(`mandate has limits for venue "${id}", which is not installed; install it or remove the block`);
    const r = schema.safeParse(block);
    if (!r.success) throw new Error(`mandate venues.${id}: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "block"}: ${i.message}`).join("; ")}`);
    venues[id] = r.data as VenueBlock;
  }
  return { ...m, venues };
}

/** First key that appears twice in one object, compared decoded. Expects text JSON.parse accepted. */
function duplicateKey(text: string): string | undefined {
  const objects: (Set<string> | undefined)[] = [];
  let atKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const keys = objects.at(-1);
      if (keys && atKey) {
        const k = JSON.parse(text.slice(i, j + 1)) as string;
        if (keys.has(k)) return k;
        keys.add(k);
        atKey = false;
      }
      i = j;
    } else if (c === "{" || c === "[") {
      objects.push(c === "{" ? new Set() : undefined);
      atKey = c === "{";
    } else if (c === "}" || c === "]") {
      objects.pop();
      atKey = false;
    } else if (c === ",") atKey = objects.at(-1) !== undefined;
  }
  return undefined;
}

/** Parsed once at boot. A malformed or expired mandate stops the process: fail closed. */
export function loadMandate(file: URL | string, limitsFor: LimitsFor = builtinLimits): { mandate: Mandate; bytes: Buffer; hash: `0x${string}` } {
  const bytes = readFileSync(file);
  const text = bytes.toString("utf8");
  const json: unknown = JSON.parse(text);
  // The parser keeps the last of two equal keys while a reader sees the first; the signed file must say one thing.
  const dup = duplicateKey(text);
  if (dup !== undefined) throw new Error(`mandate has the key ${JSON.stringify(dup.slice(0, 40))} twice in one object`);
  const mandate = parseMandate(json, limitsFor);
  return { mandate, bytes, hash: keccak256(bytes) };
}

// ---------- owner signature (EIP-712) ----------
// The signature cannot live inside the hashed file, so it sits next to it.
export const MANDATE_SIG_FILE = "mandate.sig.json";
/** In each state dir: the highest signed version accepted there. */
export const MANDATE_VERSION_FILE = "mandate-version.json";
/**
 * Domain { name: "Mandate", version: "1", chainId, verifyingContract: the MandateRegistry }, as MandateRegistry.sol builds it.
 * Type string: Mandate(bytes32 mandateHash,address account,uint64 version,uint64 expires).
 */
export const MANDATE_SIG_TYPES = {
  Mandate: [
    { name: "mandateHash", type: "bytes32" },
    { name: "account", type: "address" },
    { name: "version", type: "uint64" },
    { name: "expires", type: "uint64" },
  ],
} as const;
export type MandateSig = { signer: Address; signature: Hex; chainId: number; account: Address; registry: Address };
export type MandateSigCheck = { ok: true; signer: Address; chainId: number; account: Address; registry: Address } | { ok: false; reason: string };

const hexAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const MandateSigSchema = z.strictObject({ signer: hexAddress, signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/, "65-byte hex signature"), chainId: z.number().int().positive(), account: hexAddress, registry: hexAddress });

/** expires is the mandate's expiry in unix seconds; version is its policy version (the registry's uint64). */
export function mandateTypedData(o: { mandateHash: Hex; mandate: Pick<Mandate, "version" | "expires">; chainId: number; account: Address; registry: Address }) {
  return {
    domain: { name: "Mandate", version: "1", chainId: o.chainId, verifyingContract: o.registry },
    types: MANDATE_SIG_TYPES,
    primaryType: "Mandate" as const,
    message: { mandateHash: o.mandateHash, account: o.account, version: BigInt(o.mandate.version), expires: BigInt(Math.floor(Date.parse(o.mandate.expires) / 1000)) },
  };
}

/** For the CLI: an EOA owner signs (no ERC-1271); write the result as JSON to mandateSigPath(file). */
export async function signMandate(o: { mandateHash: Hex; mandate: Mandate; chainId: number; account: Address; registry: Address; owner: Pick<LocalAccount, "address" | "signTypedData"> }): Promise<MandateSig> {
  const signature = await o.owner.signTypedData(mandateTypedData(o));
  return { signer: o.owner.address, signature, chainId: o.chainId, account: o.account, registry: o.registry };
}

/** The message is rebuilt from the loaded file; the sidecar's own `signer` is never trusted, only `owner` is. */
export async function verifyMandateSignature(o: { mandateHash: Hex; mandate: Mandate; sig: MandateSig | undefined; owner?: Address; chainId?: number; account?: Address; registry?: Address }): Promise<MandateSigCheck> {
  const no = (reason: string): MandateSigCheck => ({ ok: false, reason });
  const { sig } = o;
  if (!sig) return no(`no ${MANDATE_SIG_FILE} next to the mandate`);
  if (o.chainId !== undefined && sig.chainId !== o.chainId) return no(`signed for chain ${sig.chainId}, running on chain ${o.chainId}`);
  if (o.account !== undefined && !isAddressEqual(sig.account, o.account)) return no(`signed for account ${sig.account}, running as ${o.account}`);
  if (o.registry !== undefined && !isAddressEqual(sig.registry, o.registry)) return no(`signed for registry ${sig.registry}, running with ${o.registry}`);
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({ ...mandateTypedData({ ...o, chainId: sig.chainId, account: sig.account, registry: sig.registry }), signature: sig.signature });
  } catch {
    return no("the signature does not parse");
  }
  if (!isAddressEqual(signer, sig.signer)) return no("the signature is not over this mandate file, chain, account and registry");
  if (o.owner !== undefined && !isAddressEqual(signer, o.owner)) return no(`signed by ${signer}, not by the owner ${o.owner}`);
  return { ok: true, signer, chainId: sig.chainId, account: sig.account, registry: sig.registry };
}

export const mandateSigPath = (file: URL | string) => join(dirname(typeof file === "string" ? file : fileURLToPath(file)), MANDATE_SIG_FILE);

function readMandateSig(file: URL | string): MandateSig | undefined {
  let text: string;
  try {
    text = readFileSync(mandateSigPath(file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const r = MandateSigSchema.safeParse(JSON.parse(text));
  if (!r.success) throw new Error(`${MANDATE_SIG_FILE}: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}`);
  return r.data as MandateSig;
}

const REGISTRY_ABI = parseAbi([
  "function mandateOf(address agent) view returns ((bool active, bool paused, uint64 policyVersion, uint256 maxTradeUsd, uint16 maxOracleDeviationBps, uint16 maxSlippageBps, bytes32 mandateHash, uint256 maxDailyUsd))",
]);
/** The version the registry last accepted for this account; a signed mandate below it is a rollback. */
export async function registryPolicyVersion(client: Pick<PublicClient, "readContract">, registry: Address, account: Address): Promise<bigint> {
  return (await client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "mandateOf", args: [account] })).policyVersion;
}

function acceptedVersion(file: string): number {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
  let v: unknown;
  try {
    v = (JSON.parse(text) as { version?: unknown }).version;
  } catch {
    v = undefined;
  }
  if (!Number.isSafeInteger(v)) throw new Error(`${file} has no version; fix or delete the file`);
  return v as number;
}

/**
 * loadMandate plus the owner signature check. With requireSigned, a missing, malformed or foreign signature throws
 * (fail closed), and so does requireSigned without an owner; otherwise `signature` says why it is not valid.
 * A valid signature on a version below the highest accepted in `versionFile`, or below the registry's, is a rollback.
 */
export async function loadSignedMandate(
  file: URL | string,
  limitsFor: LimitsFor = builtinLimits,
  o: { requireSigned?: boolean; owner?: Address; chainId?: number; account?: Address; registry?: Address; versionFile?: string; onchainVersion?: () => Promise<bigint | number> } = {},
): Promise<ReturnType<typeof loadMandate> & { signature: MandateSigCheck }> {
  if (o.requireSigned && o.owner === undefined) throw new Error("requireSigned needs the owner address to check the mandate signature against");
  const loaded = loadMandate(file, limitsFor);
  const v = loaded.mandate.version;
  const seen = o.versionFile ? acceptedVersion(o.versionFile) : 0;
  let signature: MandateSigCheck;
  try {
    signature = await verifyMandateSignature({ mandateHash: loaded.hash, mandate: loaded.mandate, sig: readMandateSig(file), owner: o.owner, chainId: o.chainId, account: o.account, registry: o.registry });
    if (signature.ok && v < seen) signature = { ok: false, reason: `version ${v} is older than version ${seen}, accepted here before; raise "version" and sign again` };
    if (signature.ok && o.onchainVersion) {
      const onchain = await o.onchainVersion().catch((e: unknown) => {
        // viem's long message can carry the RPC URL and its key; the reason is shown in /api/state.
        const why = (e as { shortMessage?: string }).shortMessage ?? (e instanceof Error ? e.message : String(e));
        throw new Error(`could not read the registry's policyVersion: ${safeText(why, 200)}`);
      });
      if (v < onchain) signature = { ok: false, reason: `version ${v} is older than the registry's policyVersion ${onchain}; raise "version" and sign again` };
    }
  } catch (e) {
    signature = { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
  if (o.requireSigned && !signature.ok) throw new Error(`mandate signature required: ${signature.reason}`);
  if (signature.ok && o.versionFile && v > seen) {
    mkdirSync(dirname(o.versionFile), { recursive: true, mode: 0o700 });
    const tmp = `${o.versionFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: v })}\n`, { mode: 0o600 });
    renameSync(tmp, o.versionFile);
  }
  return { ...loaded, signature };
}

export function isExpired(m: Mandate, now = Date.now()): boolean {
  return Date.parse(m.expires) <= now;
}
