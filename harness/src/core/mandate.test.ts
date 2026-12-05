import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashTypedData, keccak256, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BUILTIN_VENUE_KINDS, builtinLimits, LendingLimitsSchema, loadMandate, loadSignedMandate, MANDATE_SIG_FILE, mandateTypedData, parseMandate, signMandate, STANDARD_LIMITS } from "./mandate.ts";

const FILE = new URL("../../mandate.json", import.meta.url);
const json = () => JSON.parse(readFileSync(FILE, "utf8"));
const LENDING = { supply: ["WETH"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 1000, max_trade_usd: 1000 };

describe("mandate venue blocks", () => {
  it("loads the signed mandate with the built-in venues' schemas; the hash is over the file bytes", () => {
    const { mandate, hash } = loadMandate(FILE);
    assert.deepEqual(Object.keys(mandate.venues), Object.keys(BUILTIN_VENUE_KINDS));
    assert.equal(hash, keccak256(readFileSync(FILE)));
    assert.equal(mandate.venues.hyperliquid?.max_leverage, 3);
    assert.equal(JSON.stringify(mandate), JSON.stringify(json()), "the agent prompt embeds the parsed mandate, so it must read as the file does");
  });

  it("fails closed on a block for a venue that is not installed", () => {
    const m = json();
    m.venues["compound-v3"] = LENDING;
    assert.throws(() => parseMandate(m), /limits for venue "compound-v3", which is not installed/);
    const withPlugin = parseMandate(m, (id) => (id === "compound-v3" ? STANDARD_LIMITS.lending : builtinLimits(id)));
    assert.deepEqual(withPlugin.venues["compound-v3"], LENDING);
  });

  it("accepts an installed venue with no block (it simply cannot act)", () => {
    const m = json();
    delete m.venues["aave-v4"];
    assert.equal(Object.hasOwn(parseMandate(m).venues, "aave-v4"), false);
  });

  it("checks each block with its venue's schema: strict by default, extendable by a plugin", () => {
    const m = json();
    m.venues["aave-v3"].max_borrow_usdd = 1;
    assert.throws(() => parseMandate(m), /venues\.aave-v3/);
    const extended = LendingLimitsSchema.extend({ max_utilization_pct: LendingLimitsSchema.shape.max_trade_usd });
    const ext = { venues: { "my-lend": { ...LENDING, max_utilization_pct: 80 } } };
    const limitsFor = (id: string) => (id === "my-lend" ? extended : undefined);
    assert.equal(parseMandate({ ...json(), ...ext }, limitsFor).venues["my-lend"]?.max_utilization_pct, 80);
    assert.throws(() => parseMandate({ ...json(), venues: { "my-lend": { ...LENDING, min_health_factor: 1 } } }, limitsFor), /min_health_factor/);
  });

  it("rejects keys that are not venue ids", () => {
    for (const key of ["__proto__", "Aave", "a"]) {
      const m = JSON.parse(`{"venues": {${JSON.stringify(key)}: {}}}`);
      assert.throws(() => parseMandate({ ...json(), venues: m.venues }), /is not a venue id/, key);
    }
  });
});

describe("mandate file", () => {
  const text = readFileSync(FILE, "utf8");
  const write = (body: string) => {
    const file = join(mkdtempSync(join(tmpdir(), "core-mandate-")), "mandate.json");
    writeFileSync(file, body);
    return file;
  };

  it("rejects a key that appears twice in one object, at any depth, compared decoded", () => {
    const twice: [string, string][] = [
      [text.replace('"version": 8,', '"version": 8, "version": 9,'), "version"],
      [text.replace('"max_borrow_usd": 20000,', '"max_borrow_usd": 20000, "max_borrow_usd": 900000,'), "max_borrow_usd"],
      [text.replace('"max_trade_usd": 10000', '"max_trade_usd": 10000, "max_trade_\\u0075sd": 1'), "max_trade_usd"],
    ];
    for (const [body, key] of twice) {
      assert.notEqual(body, text);
      assert.throws(() => loadMandate(write(body)), new RegExp(`the key "${key}" twice`), key);
    }
  });

  it("allows the same key in different objects and brace-like text inside strings", () => {
    const body = text.replace('"mandate_id": "m-2026-0412"', '"mandate_id": "m{\\"a\\":1,\\"a\\":2}[,]"');
    assert.notEqual(body, text);
    assert.equal(loadMandate(write(body)).mandate.mandate_id, 'm{"a":1,"a":2}[,]');
  });
});

describe("signed mandate (EIP-712)", () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const account = privateKeyToAccount(generatePrivateKey()).address;
  const chainId = 31337;
  const registry = privateKeyToAccount(generatePrivateKey()).address;
  const signedHome = async (signer = owner, edit: (sig: Record<string, unknown>) => void = () => undefined) => {
    const file = join(mkdtempSync(join(tmpdir(), "core-signed-")), "mandate.json");
    writeFileSync(file, readFileSync(FILE));
    const { mandate, hash } = loadMandate(file);
    const sig: Record<string, unknown> = await signMandate({ mandateHash: hash, mandate, chainId, account, registry, owner: signer });
    edit(sig);
    writeFileSync(join(file, "..", MANDATE_SIG_FILE), JSON.stringify(sig));
    return file;
  };
  const strict = { requireSigned: true, owner: owner.address, chainId, account, registry };

  it("accepts the owner's signature over this file, chain, account and registry", async () => {
    const r = await loadSignedMandate(await signedHome(), builtinLimits, strict);
    assert.deepEqual(r.signature, { ok: true, signer: owner.address, chainId, account, registry });
  });

  it("builds the digest MandateRegistry.mandateDigest does (the contracts' known-answer vector)", async () => {
    // contracts/test/MandateRegistry.t.sol KAT_*: anvil key #0, chain 31337, registry 0x5FbDB…0aa3.
    const kat = { mandateHash: keccak256(toHex("mandate")), mandate: { version: 9, expires: "2033-05-18T03:33:20Z" }, chainId: 31337, account: "0x1111111111111111111111111111111111111111", registry: "0x5FbDB2315678afecb367f032d93F642f64180aa3" } as const;
    assert.equal(hashTypedData(mandateTypedData(kat)), "0xe41620c11e8abad5e6cf23b50ab9fb9d9a71775938ae817f727e6c4aaf6f7521");
    const anvil0 = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    assert.equal(await anvil0.signTypedData(mandateTypedData(kat)), "0x6c916dc0f7d40a96a392649f9c10dbf962506a8f9810d53f805ada7c654b5f1750f934d8f11f03867522d16c120de6a9a6c259c5803631f5751974a3b77dad591c");
  });

  it("fails closed on a foreign signer, a lying signer field, an edited file, or another chain or account", async () => {
    const cases: [string, Promise<string>, RegExp, object?][] = [
      ["foreign signer", signedHome(stranger), /not by the owner/],
      ["lying signer field", signedHome(stranger, (s) => (s.signer = owner.address)), /not over this mandate file/],
      ["another chain", signedHome(), /signed for chain 31337, running on chain 1/, { chainId: 1 }],
      ["another account", signedHome(), /signed for account/, { account: stranger.address }],
      ["another registry", signedHome(), /signed for registry/, { registry: stranger.address }],
    ];
    for (const [name, home, why, over] of cases) await assert.rejects(loadSignedMandate(await home, builtinLimits, { ...strict, ...over }), why, name);
    const edited = await signedHome();
    writeFileSync(edited, `${readFileSync(edited, "utf8")} `);
    await assert.rejects(loadSignedMandate(edited, builtinLimits, strict), /not over this mandate file/);
    const forged = await signedHome(owner, (s) => (s.chainId = 1));
    await assert.rejects(loadSignedMandate(forged, builtinLimits, { ...strict, chainId: 1 }), /not over this mandate file/);
    const moved = await signedHome(owner, (s) => (s.registry = stranger.address));
    await assert.rejects(loadSignedMandate(moved, builtinLimits, { ...strict, registry: stranger.address }), /not over this mandate file/);
  });

  it("fails closed on a missing or malformed signature, and on requireSigned without an owner", async () => {
    const unsigned = write(readFileSync(FILE, "utf8"));
    await assert.rejects(loadSignedMandate(unsigned, builtinLimits, strict), /mandate signature required: no mandate\.sig\.json/);
    const malformed = await signedHome(owner, (s) => (s.signature = "0x1234"));
    await assert.rejects(loadSignedMandate(malformed, builtinLimits, strict), /65-byte hex signature/);
    await assert.rejects(loadSignedMandate(await signedHome(), builtinLimits, { requireSigned: true }), /needs the owner address/);
  });

  it("without requireSigned, loads and says why the signature is not valid", async () => {
    const r = await loadSignedMandate(write(readFileSync(FILE, "utf8")), builtinLimits, { owner: owner.address });
    assert.deepEqual(r.signature, { ok: false, reason: "no mandate.sig.json next to the mandate" });
    const foreign = await loadSignedMandate(await signedHome(stranger), builtinLimits, { owner: owner.address });
    assert.equal(foreign.signature.ok, false);
  });

  it("refuses a signed mandate older than one accepted from this state dir, or than the registry's version", async () => {
    const versionFile = join(mkdtempSync(join(tmpdir(), "core-version-")), "state", "mandate-version.json");
    const at = async (version: number) => {
      const file = write(JSON.stringify({ ...json(), version }));
      const { mandate, hash } = loadMandate(file);
      writeFileSync(join(file, "..", MANDATE_SIG_FILE), JSON.stringify(await signMandate({ mandateHash: hash, mandate, chainId, account, registry, owner })));
      return file;
    };
    const o = { ...strict, versionFile };
    await loadSignedMandate(await at(5), builtinLimits, o);
    await assert.rejects(loadSignedMandate(await at(4), builtinLimits, o), /version 4 is older than version 5, accepted here before/);
    await loadSignedMandate(await at(5), builtinLimits, o);
    const loose = await loadSignedMandate(await at(4), builtinLimits, { ...o, requireSigned: false });
    assert.match(loose.signature.ok ? "" : loose.signature.reason, /older than version 5/);
    await assert.rejects(loadSignedMandate(await at(6), builtinLimits, { ...o, onchainVersion: async () => 7n }), /version 6 is older than the registry's policyVersion 7/);
    await assert.rejects(loadSignedMandate(await at(6), builtinLimits, { ...o, onchainVersion: () => Promise.reject(new Error("rpc down")) }), /could not read the registry's policyVersion: rpc down/);
    await loadSignedMandate(await at(7), builtinLimits, { ...o, onchainVersion: async () => 7n });
    assert.deepEqual(JSON.parse(readFileSync(versionFile, "utf8")), { version: 7 });
    let reads = 0;
    const unsigned = await loadSignedMandate(write(JSON.stringify({ ...json(), version: 9 })), builtinLimits, { owner: owner.address, versionFile, onchainVersion: async () => (reads++, 1n) });
    assert.deepEqual([unsigned.signature.ok, reads, JSON.parse(readFileSync(versionFile, "utf8")).version], [false, 0, 7], "an unsigned file reads no chain and records nothing");
  });

  function write(body: string) {
    const file = join(mkdtempSync(join(tmpdir(), "core-signed-")), "mandate.json");
    writeFileSync(file, body);
    return file;
  }
});
