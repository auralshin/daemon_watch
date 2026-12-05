import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { msgpack, type Packable } from "./msgpack.ts";
import { cloidFor, l1Hash, signL1 } from "./signing.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("msgpack", () => {
  it("uses the smallest integer encoding, like Python packb", () => {
    const cases: [number | bigint, string][] = [
      [0, "00"], [127, "7f"], [128, "cc80"], [255, "ccff"], [256, "cd0100"], [65535, "cdffff"], [65536, "ce00010000"],
      [2 ** 32, "cf0000000100000000"], [100000000000, "cf000000174876e800"], [2n ** 63n, "cf8000000000000000"],
      [-1, "ff"], [-32, "e0"], [-33, "d0df"], [-128, "d080"], [-129, "d1ff7f"], [-32769, "d2ffff7fff"],
    ];
    for (const [v, want] of cases) assert.equal(hex(msgpack(v)), want, String(v));
  });
  it("encodes strings, arrays, nil and booleans", () => {
    assert.equal(hex(msgpack("a")), "a161");
    assert.equal(hex(msgpack("x".repeat(31))).slice(0, 2), "bf");
    assert.equal(hex(msgpack("x".repeat(32))).slice(0, 4), "d920");
    assert.equal(hex(msgpack("é")), "a2c3a9");
    assert.equal(hex(msgpack([null, true, false])), "93c0c3c2");
    assert.equal(hex(msgpack(Array(16).fill(0))).slice(0, 6), "dc0010");
  });
  it("keeps map insertion order and drops undefined fields", () => {
    assert.equal(hex(msgpack({ b: 1, a: 2 })), "82a16201a16102");
    assert.equal(hex(msgpack({ a: undefined, b: true })), "81a162c3");
  });
  it("refuses floats and unsafe integers instead of silently encoding float64", () => {
    assert.throws(() => msgpack(1.5), /non-integer/);
    assert.throws(() => msgpack(2 ** 53), /non-integer/);
    assert.throws(() => msgpack(2n ** 64n), /too large/);
  });
});

// Python SDK tests/signing_test.py vectors (docs/research/hyperliquid.md section 4).
const acct = privateKeyToAccount("0x0123456789012345678901234567890123456789012345678901234567890123");
const order = { type: "order", orders: [{ a: 1, b: true, p: "100", s: "100", r: false, t: { limit: { tif: "Gtc" } } }], grouping: "na" };
const dummy = { type: "dummy", num: 100000000000 };
const vectors = [
  { name: "order mainnet", action: order, network: "mainnet", r: "0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e", s: "0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e", v: 28 },
  { name: "order testnet", action: order, network: "testnet", r: "0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54", s: "0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5", v: 27 },
  {
    name: "order with cloid mainnet",
    action: { ...order, orders: [{ ...order.orders[0], c: "0x00000000000000000000000000000001" }] },
    network: "mainnet",
    r: "0x041ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3",
    s: "0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da",
    v: 27,
  },
  {
    name: "trigger order mainnet",
    action: { ...order, orders: [{ a: 1, b: true, p: "100", s: "100", r: false, t: { trigger: { isMarket: true, triggerPx: "103", tpsl: "sl" } } }] },
    network: "mainnet",
    r: "0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9",
    s: "0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405",
    v: 27,
  },
  { name: "dummy mainnet", action: dummy, network: "mainnet", r: "0x053749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298", s: "0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8", v: 27 },
  { name: "dummy testnet", action: dummy, network: "testnet", r: "0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510", s: "0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613", v: 28 },
  {
    name: "dummy with vault mainnet",
    action: dummy,
    network: "mainnet",
    vault: "0x1719884eb866cb12b2287399b15f7db5e7d775ea",
    r: "0x003c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239",
    s: "0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c",
    v: 28,
  },
  { name: "scheduleCancel mainnet", action: { type: "scheduleCancel" }, network: "mainnet", r: "0x6cdfb286702f5917e76cd9b3b8bf678fcc49aec194c02a73e6d4f16891195df9", s: "0x6557ac307fa05d25b8d61f21fb8a938e703b3d9bf575f6717ba21ec61261b2a0", v: 27 },
  {
    name: "scheduleCancel with time testnet",
    action: { type: "scheduleCancel", time: 123456789 },
    network: "testnet",
    r: "0x4e4f2dbd4107c69783e251b7e1057d9f2b9d11cee213441ccfa2be63516dc5bc",
    s: "0x706c656b23428c8ba356d68db207e11139ede1670481a9e01ae2dfcdb0e1a678",
    v: 27,
  },
] as const;

describe("L1 signing", () => {
  it("reproduces the phantom-agent connectionId", () => {
    const action = { type: "order", orders: [{ a: 4, b: true, p: "1670.1", s: "0.0147", r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na" };
    assert.equal(l1Hash(action, 1677777606040), "0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908");
  });
  for (const vec of vectors) {
    it(`reproduces ${vec.name}`, async () => {
      const sig = await signL1(acct, vec.action as Packable, { nonce: 0, network: vec.network, vault: "vault" in vec ? vec.vault : null });
      assert.deepEqual(sig, { r: vec.r, s: vec.s, v: vec.v });
    });
  }
  it("reproduces the usdSend vector (user-signed; the harness never signs these, checked for completeness)", async () => {
    const sig = await acct.signTypedData({
      domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 0x66eee, verifyingContract: "0x0000000000000000000000000000000000000000" },
      types: { "HyperliquidTransaction:UsdSend": [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "amount", type: "string" }, { name: "time", type: "uint64" }] },
      primaryType: "HyperliquidTransaction:UsdSend",
      message: { hyperliquidChain: "Testnet", destination: "0x5e9ee1089755c3435139848e47e6635505d5a13a", amount: "1", time: 1687816341423n },
    });
    assert.equal(sig.slice(2, 66), "637b37dd731507cdd24f46532ca8ba6eec616952c56218baeff04144e4a77073");
    assert.equal(sig.slice(66, 130), "11a6a24900e6e314136d2592e2f8d502cd89b7c15b198e1bee043c9589f9fad7");
    assert.equal(parseInt(sig.slice(130), 16), 27);
  });
  it("appends the expiresAfter suffix only when set", () => {
    assert.notEqual(l1Hash(dummy, 0, null, 1), l1Hash(dummy, 0));
    assert.notEqual(l1Hash(dummy, 0, null, 0), l1Hash(dummy, 0));
  });
});

describe("cloid", () => {
  it("is 16 lowercase hex bytes, deterministic per (order, nonce), distinct across nonces", () => {
    const c = cloidFor(order, 1);
    assert.match(c, /^0x[0-9a-f]{32}$/);
    assert.equal(cloidFor(order, 1), c);
    assert.notEqual(cloidFor(order, 2), c);
  });
});
