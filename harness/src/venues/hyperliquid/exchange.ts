// Live /exchange client, signed by the agent key. Never retried: a lost response is resolved by
// looking the cloid up (orderStatus), and the signed nonce makes a duplicate send harmless anyway.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Clock } from "../../core/types.ts";
import { API_URL } from "./info.ts";
import type { Packable } from "./msgpack.ts";
import { signL1, type Network } from "./signing.ts";

export type OrderWire = { a: number; b: boolean; p: string; s: string; r: boolean; t: { limit: { tif: "Alo" | "Ioc" | "Gtc" } }; c?: Hex };
/** Per-item outcome as the venue reports it. */
export type ItemStatus = { resting?: { oid: number }; filled?: { totalSz: string; avgPx: string; oid: number }; error?: string } | "success";

/** Signed expiry, inside the 10 s request timeout. Local time past expiresAfter + EXPIRY_SKEW_MS means the venue has decided. */
export const EXPIRES_IN_MS = 5_000;
export const EXPIRY_SKEW_MS = 5_000;
/** The venue answered and refused the action, so it cannot land later. */
export class RejectedByVenue extends Error {}

/** Monotonic per-signer nonce, persisted before use so a restart never reuses one. */
export function createNonceStore(path: string, clock: Clock) {
  return (): number => {
    let last = 0;
    try {
      last = Number(readFileSync(path, "utf8").trim()) || 0;
    } catch {}
    const n = Math.max(clock.now(), last + 1);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(n));
    return n;
  };
}

export function createExchange(opts: { network: Network; agentKey: Hex; clock: Clock; noncePath: string; fetch?: typeof fetch; timeoutMs?: number }) {
  const account = privateKeyToAccount(opts.agentKey);
  const doFetch = opts.fetch ?? fetch;
  const nextNonce = createNonceStore(opts.noncePath, opts.clock);

  // Short expiry: a request stuck in transit dies at the venue instead of landing late.
  async function send(action: Packable, nonce = nextNonce(), expiresAfter = opts.clock.now() + EXPIRES_IN_MS): Promise<{ type: string; data?: { statuses: ItemStatus[] } }> {
    const signature = await signL1(account, action, { nonce, network: opts.network, expiresAfter });
    const res = await doFetch(`${API_URL[opts.network]}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, nonce, signature, vaultAddress: null, expiresAfter }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`hyperliquid exchange HTTP ${res.status}`);
    const json = (await res.json()) as { status?: string; response?: unknown };
    if (json?.status !== "ok") throw new RejectedByVenue(`hyperliquid rejected the action: ${String(typeof json?.response === "string" ? json.response : JSON.stringify(json)).slice(0, 200)}`);
    return json.response as { type: string; data?: { statuses: ItemStatus[] } };
  }

  const first = (r: { data?: { statuses: ItemStatus[] } }): ItemStatus => {
    const s = r.data?.statuses?.[0];
    if (s === undefined) throw new Error("hyperliquid response has no status");
    return s;
  };

  return {
    agent: account.address,
    nextNonce,
    /** The caller picks the nonce to derive the cloid, and may pick expiresAfter to know when a lost send is settled. */
    async order(order: OrderWire, nonce: number, expiresAfter?: number): Promise<ItemStatus> {
      return first(await send({ type: "order", orders: [order], grouping: "na" }, nonce, expiresAfter));
    },
    async cancelByCloid(asset: number, cloid: Hex): Promise<ItemStatus> {
      return first(await send({ type: "cancelByCloid", cancels: [{ asset, cloid }] }));
    },
    async updateLeverage(asset: number, leverage: number): Promise<void> {
      await send({ type: "updateLeverage", asset, isCross: false, leverage });
    },
    /** Dead man's switch, backstop only: cancels all open orders (not positions), at most 10 firings a day. null clears it. */
    async scheduleCancel(at: number | null): Promise<void> {
      if (at !== null && at < opts.clock.now() + 5_000) throw new Error("scheduleCancel time must be at least 5s ahead");
      await send(at === null ? { type: "scheduleCancel" } : { type: "scheduleCancel", time: at });
    },
  };
}
