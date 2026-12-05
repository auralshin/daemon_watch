// The msgpack subset Hyperliquid actions need, byte-identical to Python msgpack.packb defaults:
// maps in insertion order, smallest int encoding, str type, and no floats at all.
export type Packable = null | boolean | number | bigint | string | Packable[] | { [k: string]: Packable | undefined };

function be(n: bigint, len: number, out: number[]): void {
  for (let i = len - 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
}

function header(len: number, fix: number, fixMax: number, c16: number, c32: number, out: number[]): void {
  if (len < fixMax) out.push(fix | len);
  else if (len < 65536) sized(c16, BigInt(len), 2, out);
  else sized(c32, BigInt(len), 4, out);
}

function sized(code: number, n: bigint, len: number, out: number[]): void {
  out.push(code);
  be(n & ((1n << BigInt(8 * len)) - 1n), len, out);
}

function int(n: bigint, out: number[]): void {
  if (n >= 0n) {
    if (n < 128n) out.push(Number(n));
    else if (n < 256n) sized(0xcc, n, 1, out);
    else if (n < 65536n) sized(0xcd, n, 2, out);
    else if (n < 4294967296n) sized(0xce, n, 4, out);
    else if (n < 1n << 64n) sized(0xcf, n, 8, out);
    else throw new Error("integer too large for msgpack");
  } else {
    if (n >= -32n) out.push(Number(n & 0xffn));
    else if (n >= -128n) sized(0xd0, n, 1, out);
    else if (n >= -32768n) sized(0xd1, n, 2, out);
    else if (n >= -2147483648n) sized(0xd2, n, 4, out);
    else if (n >= -(1n << 63n)) sized(0xd3, n, 8, out);
    else throw new Error("integer too small for msgpack");
  }
}

function pack(v: Packable, out: number[]): void {
  if (v === null) out.push(0xc0);
  else if (v === true) out.push(0xc3);
  else if (v === false) out.push(0xc2);
  else if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`non-integer number in action: ${v}`);
    int(BigInt(v), out);
  } else if (typeof v === "bigint") int(v, out);
  else if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    if (b.length < 32) out.push(0xa0 | b.length);
    else if (b.length < 256) out.push(0xd9, b.length);
    else header(b.length, 0, 0, 0xda, 0xdb, out);
    for (const x of b) out.push(x);
  } else if (Array.isArray(v)) {
    header(v.length, 0x90, 16, 0xdc, 0xdd, out);
    for (const x of v) pack(x, out);
  } else {
    // Optional fields are dropped, never sent as nil: the venue hashes what it receives.
    const keys = Object.keys(v).filter((k) => v[k] !== undefined);
    header(keys.length, 0x80, 16, 0xde, 0xdf, out);
    for (const k of keys) {
      pack(k, out);
      pack(v[k] as Packable, out);
    }
  }
}

export function msgpack(v: Packable): Uint8Array {
  const out: number[] = [];
  pack(v, out);
  return Uint8Array.from(out);
}
