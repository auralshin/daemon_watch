// Uniswap v4 swaps and liquidity through the guarded pool. The GuardHook and the AgentAccount re-check the mandate on-chain,
// so this adapter is the first of independent locks, not the only one.
import { decodeAbiParameters, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, encodePacked, erc20Abi, formatUnits, isAddress, keccak256, pad, parseAbi, parseAbiItem, parseEventLogs, parseUnits, type Abi, type Address, type Hex } from "viem";
import registryJson from "../../abi/MandateRegistry.json" with { type: "json" };
import routerJson from "../../abi/GuardedRouter.json" with { type: "json" };
import accountJson from "../../abi/AgentAccount.json" with { type: "json" };
import type { EvmDeps, PoolKeyJson } from "../core/evm.ts";
import { isStable } from "../core/portfolio.ts";
import type { ActorContext, Built, GateOutcome, LpAction, Position, Reconciled, SimOutcome, SwapAction, VenueAdapter, VenueSnapshot } from "../core/types.ts";
import { decodeRevert, decodeRevertData } from "./revert.ts";
import { shownSymbol } from "./tokens.ts";

const registryAbi = registryJson as Abi;
const routerAbi = routerJson as Abi;
const accountAbi = accountJson as Abi;
// Contract surface newer than abi/ (until fork-setup re-exports it).
const registryV2Abi = parseAbi([
  "function mandateOf(address agent) view returns ((bool active, bool paused, uint64 policyVersion, uint256 maxTradeUsd, uint16 maxOracleDeviationBps, uint16 maxSlippageBps, bytes32 mandateHash, uint256 maxDailyUsd))",
  "function spentToday(address agent) view returns (uint256)",
]) as Abi;
const modifiedEvent = parseAbiItem("event LiquidityModified(address indexed agent, bytes32 indexed poolId, int24 tickLower, int24 tickUpper, int256 liquidityDelta, int128 amount0, int128 amount1)");
const lpRouterAbi = [
  ...parseAbi([
    "function addLiquidity((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, int24 tickLower, int24 tickUpper, uint128 liquidity, uint128 amount0Max, uint128 amount1Max, uint256 deadline) returns (int128 amount0, int128 amount1)",
    "function removeLiquidity((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, int24 tickLower, int24 tickUpper, uint128 liquidity, uint128 amount0Min, uint128 amount1Min, uint256 deadline) returns (int128 amount0, int128 amount1)",
  ]),
  modifiedEvent,
] as Abi;
const managerAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]) as Abi;

type UniAction = SwapAction | LpAction;
type Token = { symbol: string; address: Address; decimals: number };
type Call = { to: Address; data: Hex };
type OnchainMandate = { active: boolean; paused: boolean; policyVersion: bigint; maxTradeUsd: bigint; maxOracleDeviationBps: number; maxSlippageBps: number; mandateHash: Hex; maxDailyUsd: bigint };
/** A swap whose tokens, pool and raw amount are known. */
type Resolved = { tIn: Token; tOut: Token; key: PoolKeyJson; amountIn: bigint };
type SwapPlan = Resolved & { kind: "swap"; usdIn: bigint; quoteOut: bigint; minOut: bigint; maxDevBps: number; calls: Call[] };
/** An LP action whose tokens, pool and ticks are known. Prices are b (pair[1]) in units of a (pair[0]). */
type LpResolved = { a: Token; b: Token; key: PoolKeyJson; poolId: Hex; tickLower: number; tickUpper: number };
/** quote and limits are raw token0/token1 amounts: paid in for an add, received for a remove. */
type LpPlan = LpResolved & { kind: "lp"; add: boolean; liquidity: bigint; quote: [bigint, bigint]; limits: [bigint, bigint]; maxDevBps: number; calls: Call[] };
type Plan = SwapPlan | LpPlan;

const MAX128 = 2n ** 128n - 1n;
const MAX_TICK = 887272;
// v4-core StateLibrary: pools mapping slot and the positions offset inside Pool.State.
const POOLS_SLOT = 6n;
const POSITIONS_OFFSET = 6n;

const fmtUsd = (v: bigint) => `$${Number(formatUnits(v, 8)).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isPoolKey = (x: unknown): x is PoolKeyJson => {
  const k = x as Partial<Record<keyof PoolKeyJson, unknown>> | null;
  return !!k && typeof k === "object" && [k.currency0, k.currency1, k.hooks].every((a) => typeof a === "string" && isAddress(a, { strict: false })) && Number.isInteger(k.fee) && Number.isInteger(k.tickSpacing);
};
/** Eight significant digits in plain decimals, so a printed range parses back to the same ticks and passes the action schema. */
const fmtPx = (p: number) => p.toFixed(Math.min(18, Math.max(0, 7 - Math.floor(Math.log10(p))))).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
const poolIdOf = (k: PoolKeyJson): Hex =>
  keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
const slotAt = (key: Hex, n: bigint): Hex => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [key, n]));
/** A swap from a stablecoin adds exposure, into one removes it, risky to risky (or stable to stable) moves none. */
const swapExposure = (tokenIn: string, tokenOut: string, usd: number) => (isStable(tokenIn) === isStable(tokenOut) ? 0 : isStable(tokenIn) ? usd : -usd);

// Pool maths on floats: prices and sizing only. Every amount that is paid or received comes from a simulation.
const aIs0 = (r: LpResolved) => same(r.key.currency0, r.a.address);
const tokensOf = (r: LpResolved): [Token, Token] => (aIs0(r) ? [r.a, r.b] : [r.b, r.a]);
/** Price of b in a from a raw pool price (token1 per token0 in raw units), and back. */
const pxOfRaw = (r: LpResolved, raw: number) => (aIs0(r) ? 10 ** (r.b.decimals - r.a.decimals) / raw : raw * 10 ** (r.b.decimals - r.a.decimals));
const rawOfPx = (r: LpResolved, px: number) => (aIs0(r) ? 10 ** (r.b.decimals - r.a.decimals) / px : px / 10 ** (r.b.decimals - r.a.decimals));
const rangeOf = (r: LpResolved) => [r.tickLower, r.tickUpper].map((t) => pxOfRaw(r, 1.0001 ** t)).sort((x, y) => x - y);
/** Raw token0/token1 amounts `liquidity` holds in the position's range at sqrt price sp (Uniswap v3 whitepaper 6.29-6.30). */
function amountsOf(r: LpResolved, sp: number, liquidity: number): [number, number] {
  const sa = 1.0001 ** (r.tickLower / 2), sb = 1.0001 ** (r.tickUpper / 2), s = Math.min(Math.max(sp, sa), sb);
  return [liquidity * (1 / s - 1 / sb), liquidity * (s - sa)];
}

export function createUniswapV4Adapter(deps: EvmDeps): VenueAdapter<UniAction> {
  const { publicClient: pc, deployment: d, account } = deps;
  // Pools are config: every pool key in the deployment (ethPool, btcPool, an optional `pools` list) that carries our guard hook.
  const extra = (d as { pools?: unknown }).pools;
  const pools = [...Object.values(d), ...(Array.isArray(extra) ? extra : [])].filter(isPoolKey).filter((p) => same(p.hooks, d.hook));
  const addresses: Address[] = [];
  for (const p of pools) for (const a of [p.currency0, p.currency1]) if (!addresses.some((x) => same(x, a))) addresses.push(a);
  const poolsFor = (a: Address, b: Address) => pools.filter((p) => (same(p.currency0, a) && same(p.currency1, b)) || (same(p.currency0, b) && same(p.currency1, a)));
  // LP is live only where the deployment has a GuardedLiquidityRouter.
  const lr = (d as { liquidityRouter?: unknown }).liquidityRouter;
  const lpRouter = typeof lr === "string" && isAddress(lr, { strict: false }) ? lr : undefined;

  const read = <T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
    pc.readContract({ address, abi, functionName, args }) as Promise<T>;
  // Symbol and decimals come from each pool token once; a symbol only selects a token by exact match with a mandate symbol.
  let infos: Promise<Token[]> | undefined;
  const poolTokens = () =>
    (infos ??= Promise.all(
      addresses.map(async (address) => {
        const [symbol, decimals] = await Promise.all([read<string>(address, erc20Abi, "symbol"), read<number>(address, erc20Abi, "decimals")]);
        return { symbol, address, decimals };
      }),
    ).catch((e) => {
      infos = undefined;
      throw e;
    }));
  const onchain = () => read<OnchainMandate>(d.registry, registryV2Abi, "mandateOf", [account]);
  const usdValue = (t: Token, amount: bigint) => read<bigint>(d.registry, registryAbi, "usdValue", [t.address, amount]);
  const usdPer = async (t: Token) => Number(formatUnits(await usdValue(t, 10n ** BigInt(t.decimals)), 8));
  const venue = (ctx: ActorContext) => {
    const v = ctx.mandate.venues["uniswap-v4"];
    if (!v) throw new Error("uniswap-v4 is not in the mandate");
    return v;
  };
  const capOf = (ctx: ActorContext, m: OnchainMandate) => {
    const mandateCap = BigInt(Math.floor(venue(ctx).max_trade_usd)) * 10n ** 8n;
    return mandateCap < m.maxTradeUsd ? mandateCap : m.maxTradeUsd;
  };
  const inMandate = (ctx: ActorContext, x: string, y: string) => venue(ctx).pairs.some(([p, q]) => (p === x && q === y) || (p === y && q === x));
  /** The hook's per-day spend cap (swap input plus LP adds), so a capped action stops here, not on-chain. */
  async function overDaily(m: OnchainMandate, usd: bigint): Promise<string | undefined> {
    const spent = await read<bigint>(d.registry, registryV2Abi, "spentToday", [account]);
    return spent + usd > m.maxDailyUsd ? `on-chain daily cap: ${fmtUsd(spent)} of ${fmtUsd(m.maxDailyUsd)} already spent today, this adds ${fmtUsd(usd)}` : undefined;
  }

  /** Selects one pool token per symbol by exact match, or says why it cannot. */
  async function pick(symbols: readonly string[]): Promise<Token[] | string> {
    const all = await poolTokens();
    const picked: Token[] = [];
    for (const s of symbols) {
      const hits = all.filter((t) => t.symbol === s);
      if (hits.length !== 1) return hits.length ? `${s} matches ${hits.length} pool tokens; refusing to guess` : `unknown token ${s}: no guarded pool trades it`;
      picked.push(hits[0]);
    }
    return picked;
  }
  const poolOf = (x: Token, y: Token, label: string): PoolKeyJson | string => {
    const keys = poolsFor(x.address, y.address);
    return keys.length === 1 ? keys[0] : keys.length ? `${keys.length} guarded pools for ${label}; refusing to guess` : `no guarded pool for ${label}`;
  };

  /** Parses a swap into tokens, pool and raw amount, or says why it cannot be one. */
  async function resolve(a: SwapAction): Promise<Resolved | string> {
    const picked = await pick([a.tokenIn, a.tokenOut]);
    if (typeof picked === "string") return picked;
    const [tIn, tOut] = picked;
    if (tIn === tOut) return "tokenIn and tokenOut are the same";
    const key = poolOf(tIn, tOut, `${a.tokenIn}/${a.tokenOut}`);
    if (typeof key === "string") return key;
    const decimals = a.amountIn.split(".")[1]?.length ?? 0;
    if (decimals > tIn.decimals) return `${a.tokenIn} has ${tIn.decimals} decimals, amount has ${decimals}`;
    const amountIn = parseUnits(a.amountIn, tIn.decimals);
    if (amountIn === 0n) return "amount is zero";
    if (amountIn >= 2n ** 128n) return "amount is too large";
    return { tIn, tOut, key, amountIn };
  }

  /** Parses an LP action into tokens, pool and the price range rounded to the nearest usable ticks. */
  async function resolveLp(x: LpAction): Promise<LpResolved | string> {
    if (!lpRouter) return "Uniswap v4 LP is simulation-only on this deployment (no liquidity router); try it in the strategy lab";
    // The router keys the position to its caller, so only the account as caller makes the account the owner.
    if (deps.executeVia !== "agent-account") return "LP runs only through the agent account, so the position belongs to the account (owner pinned)";
    const picked = await pick(x.pair);
    if (typeof picked === "string") return picked;
    const [a, b] = picked;
    if (a === b) return "the pair names one token twice";
    const key = poolOf(a, b, x.pair.join("/"));
    if (typeof key === "string") return key;
    const lo = Number(x.lowerPx), hi = Number(x.upperPx);
    if (!(lo > 0 && hi > lo)) return "need 0 < lowerPx < upperPx";
    const r = { a, b, key, poolId: poolIdOf(key), tickLower: 0, tickUpper: 0 };
    // Nearest, not outward: the range the snapshot prints must map back to the same ticks for lp-remove.
    const s = key.tickSpacing, bound = Math.floor(MAX_TICK / s) * s;
    const [tickLower, tickUpper] = [lo, hi].map((p) => Math.round(Math.log(rawOfPx(r, p)) / Math.log(1.0001) / s) * s).sort((p, q) => p - q);
    if (!(tickLower < tickUpper)) return `range ${x.lowerPx}-${x.upperPx} is narrower than one tick spacing`;
    if (tickLower < -bound || tickUpper > bound) return `range ${x.lowerPx}-${x.upperPx} is outside the pool's price limits`;
    return { ...r, tickLower, tickUpper };
  }

  /** Pool price and oracle prices for an LP range, as b in a, and the USD value of one raw unit of token0 and token1. */
  async function priced(r: LpResolved) {
    const [word, ua, ub] = await Promise.all([read<Hex>(d.poolManager, managerAbi, "extsload", [slotAt(r.poolId, POOLS_SLOT)]), usdPer(r.a), usdPer(r.b)]);
    const slot0 = BigInt(word);
    const sqrtPriceX96 = slot0 & (2n ** 160n - 1n);
    if (sqrtPriceX96 === 0n) throw new Error("pool is not initialised");
    const sp = Number(sqrtPriceX96) / 2 ** 96;
    const poolPx = pxOfRaw(r, sp * sp), oraclePx = ub / ua;
    const [t0, t1] = tokensOf(r);
    const perRaw = (t: Token) => (t === r.a ? ua : ub) / 10 ** t.decimals;
    return { sp, tick: Number(BigInt.asIntN(24, slot0 >> 160n)), poolPx, oraclePx, devBps: (Math.abs(poolPx - oraclePx) / oraclePx) * 10_000, usd: [perRaw(t0), perRaw(t1)] as [number, number] };
  }
  type Priced = Awaited<ReturnType<typeof priced>>;
  const usdOf = (v: Priced, amounts: [number, number]) => amounts[0] * v.usd[0] + amounts[1] * v.usd[1];
  /** Liquidity worth `usd` at the pool price, rounded down. */
  const liquidityFor = (r: LpResolved, v: Priced, usd: number) => {
    // The hook values the add with each amount rounded up a raw unit, so an add of exactly the cap must stay a hair under it.
    const l = (usd * (1 - 1e-9) - v.usd[0] - v.usd[1]) / usdOf(v, amountsOf(r, v.sp, 1));
    return Number.isFinite(l) && l >= 1 ? BigInt(Math.floor(l)) : 0n;
  };
  /** The account's position: owner is the router, salt is the account (GuardedLiquidityRouter). */
  async function positionLiquidity(r: LpResolved): Promise<bigint> {
    const id = keccak256(encodePacked(["address", "int24", "int24", "bytes32"], [lpRouter!, r.tickLower, r.tickUpper, pad(account)]));
    return BigInt(await read<Hex>(d.poolManager, managerAbi, "extsload", [slotAt(id, BigInt(slotAt(r.poolId, POOLS_SLOT)) + POSITIONS_OFFSET)])) & MAX128;
  }

  /** The transaction the session key signs: through the account, or straight to the target. */
  const wrap = (c: Call): Call =>
    deps.executeVia === "agent-account" ? { to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "execute", args: [c.to, 0n, c.data] }) } : c;
  /** What the target returned, unwrapped from AgentAccount.execute. */
  const returned = (data: Hex): Hex => (deps.executeVia === "direct" ? data : (decodeFunctionResult({ abi: accountAbi, functionName: "execute", data }) as Hex));
  /** The router's caller-side amounts as positive raw token0/token1: paid in for an add, received for a remove. */
  const lpAmounts = (ret: Hex, add: boolean): [bigint, bigint] => {
    const [d0, d1] = decodeAbiParameters([{ type: "int128" }, { type: "int128" }], ret);
    const pos = (x: bigint) => (x > 0n ? x : 0n);
    return add ? [pos(-d0), pos(-d1)] : [pos(d0), pos(d1)];
  };

  async function swapCalls(r: Resolved, minOut: bigint): Promise<Call[]> {
    // The pending block carries the timestamp the next block will have, even after the chain sat idle.
    const pending = await pc.getBlock({ blockTag: "pending" });
    const zeroForOne = same(r.key.currency0, r.tIn.address);
    const swap: Call = {
      to: d.router,
      data: encodeFunctionData({ abi: routerAbi, functionName: "swap", args: [r.key, zeroForOne, r.amountIn, minOut, account, pending.timestamp + 300n] }),
    };
    const allowance = await read<bigint>(r.tIn.address, erc20Abi, "allowance", [account, d.router]);
    if (allowance >= r.amountIn) return [swap];
    const approve: Call = { to: r.tIn.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [d.router, r.amountIn] }) };
    return [approve, swap];
  }

  async function lpCalls(r: LpResolved, add: boolean, liquidity: bigint, limits: [bigint, bigint]): Promise<Call[]> {
    const pending = await pc.getBlock({ blockTag: "pending" });
    const call: Call = {
      to: lpRouter!,
      data: encodeFunctionData({ abi: lpRouterAbi, functionName: add ? "addLiquidity" : "removeLiquidity", args: [r.key, r.tickLower, r.tickUpper, liquidity, limits[0], limits[1], pending.timestamp + 300n] }),
    };
    if (!add) return [call];
    const approvals: Call[] = [];
    for (const [i, t] of tokensOf(r).entries()) {
      if (limits[i] > 0n && (await read<bigint>(t.address, erc20Abi, "allowance", [account, lpRouter])) < limits[i])
        approvals.push({ to: t.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [lpRouter!, limits[i]] }) });
    }
    return [...approvals, call];
  }

  /** eth_simulateV1 over the whole sequence, so approvals and the final call run against the same state. */
  async function simulateSeq(calls: Call[]): Promise<{ ok: true; ret: Hex } | { ok: false; detail: string }> {
    const [block] = await pc.simulateBlocks({ blocks: [{ calls: calls.map((c) => ({ account: deps.sessionWallet.account, ...wrap(c) })) }] });
    for (const r of block.calls) {
      if (r.status !== "success") {
        const rv = decodeRevertData(r.data);
        return { ok: false, detail: `would revert in ${rv.layer}: ${rv.reason}` };
      }
    }
    return { ok: true, ret: returned(block.calls.at(-1)!.data) };
  }

  async function lpPolicy(a: LpAction, ctx: ActorContext): Promise<GateOutcome> {
    const r = await resolveLp(a);
    if (typeof r === "string") return { pass: false, detail: r };
    const [lo, hi] = rangeOf(r);
    const shown = `${fmtPx(lo)}-${fmtPx(hi)} (ticks ${r.tickLower} to ${r.tickUpper})`;
    // Exits return the account's own funds, so like the hook they stay open under pause and outside the mandate.
    if (a.type === "lp-remove") return { pass: true, detail: `lp-remove of the account's own position ${shown}` };
    const [x, y] = a.pair;
    if (!inMandate(ctx, x, y)) return { pass: false, detail: `pair ${x}/${y} is not in the mandate`, nearest: `allowed pairs: ${venue(ctx).pairs.map((p) => p.join("/")).join(", ")}` };
    const [m, globalPaused, pairOk, ua, ub] = await Promise.all([
      onchain(),
      read<boolean>(d.registry, registryAbi, "globalPaused"),
      read<boolean>(d.registry, registryAbi, "isPairAllowed", [account, r.a.address, r.b.address]),
      usdPer(r.a),
      usdPer(r.b),
    ]);
    if (m.mandateHash !== ctx.mandateHash) return { pass: false, detail: "signed mandate file does not match the on-chain mandate hash" };
    if (!m.active) return { pass: false, detail: "on-chain mandate is not active" };
    if (globalPaused || m.paused) return { pass: false, detail: "kill switch is on: agent is paused on-chain" };
    if (!pairOk) return { pass: false, detail: `pair ${x}/${y} is not allowed in the on-chain registry` };
    const px = ub / ua;
    if (!(lo <= px && px <= hi))
      return { pass: false, detail: `range ${shown} does not contain the oracle price ${fmtPx(px)} ${x} per ${y}`, nearest: `lowerPx ${fmtPx(px / 1.1)} and upperPx ${fmtPx(px * 1.1)} would straddle it` };
    return { pass: true, detail: `pair allowed on-chain, range ${shown} straddles the oracle price ${fmtPx(px)}, position owned by the account, mandate v${m.policyVersion} active` };
  }

  async function lpRisk(a: LpAction, ctx: ActorContext): Promise<GateOutcome & { usdNotional?: number; exposureDeltaUsd?: number }> {
    const r = await resolveLp(a);
    if (typeof r === "string") return { pass: false, detail: r };
    const usd = Number(a.amountUsd);
    if (!(usd > 0)) return { pass: false, detail: "amountUsd must be positive" };
    if (a.type === "lp-remove") {
      const held = await positionLiquidity(r);
      const [lo, hi] = rangeOf(r).map(fmtPx);
      if (held === 0n) return { pass: false, detail: `no LP position for ${a.pair.join("/")} in range ${lo}-${hi}` };
      // A price failure throws here, so the pipeline still lets this risk-reducing exit through.
      const v = await priced(r);
      const value = usdOf(v, amountsOf(r, v.sp, Number(held)));
      return { pass: true, detail: `removes up to $${usd.toFixed(2)} of the account's $${value.toFixed(2)} position`, usdNotional: Math.min(usd, value), exposureDeltaUsd: 0 };
    }
    let v: Priced;
    try {
      v = await priced(r);
    } catch (e) {
      return { pass: false, detail: `price unavailable, failing closed: ${decodeRevert(e).reason}` };
    }
    const m = await onchain();
    const maxDev = Math.min(venue(ctx).max_price_deviation_vs_oracle_bps, m.maxOracleDeviationBps);
    // The hook does not compare the pool with the oracle on adds, so this is the only check against depositing into a pushed pool.
    if (v.devBps > maxDev)
      return { pass: false, detail: `pool price ${fmtPx(v.poolPx)} is ${v.devBps.toFixed(0)} bps from the oracle ${fmtPx(v.oraclePx)}, mandate allows ${maxDev} bps; adding liquidity now would hand value to arbitrage` };
    const usd8 = parseUnits(a.amountUsd, 8);
    const cap = capOf(ctx, m);
    if (usd8 > cap) return { pass: false, detail: `LP add is ${fmtUsd(usd8)}, per-trade cap is ${fmtUsd(cap)}`, nearest: `amountUsd ${formatUnits(cap, 8)} would pass the size check` };
    const daily = await overDaily(m, usd8);
    if (daily) return { pass: false, detail: daily };
    const need = amountsOf(r, v.sp, Number(liquidityFor(r, v, usd)));
    const toks = tokensOf(r);
    const balances = await Promise.all(toks.map((t) => read<bigint>(t.address, erc20Abi, "balanceOf", [account])));
    for (const [i, t] of toks.entries()) {
      const needed = BigInt(Math.ceil(need[i]));
      if (balances[i] < needed) return { pass: false, detail: `balance ${formatUnits(balances[i], t.decimals)} ${t.symbol} is too low; the add needs about ${formatUnits(needed, t.decimals)}` };
    }
    // The stablecoin leg turns into the other token if the price falls through the range, so it is the exposure the add can add.
    const stableLeg = toks.findIndex((t, i) => isStable(t.symbol) && !isStable(toks[1 - i].symbol));
    const exposureDeltaUsd = stableLeg < 0 ? 0 : Math.min(usd, need[stableLeg] * v.usd[stableLeg]);
    return {
      pass: true,
      detail: `${fmtUsd(usd8)} LP add within ${fmtUsd(cap)} cap and the on-chain daily cap; pool ${v.devBps.toFixed(1)} bps from the oracle; balances ok`,
      usdNotional: usd,
      exposureDeltaUsd,
    };
  }

  async function lpBuild(a: LpAction, ctx: ActorContext): Promise<Built> {
    const r = await resolveLp(a);
    if (typeof r === "string") throw new Error(r);
    const m = await onchain();
    const vb = venue(ctx);
    const slippageBps = Math.min(vb.max_slippage_bps, m.maxSlippageBps);
    const add = a.type === "lp-add";
    const usd = Number(a.amountUsd);
    let liquidity = 0n;
    let usdNotional = usd;
    if (add) liquidity = liquidityFor(r, await priced(r), usd);
    else {
      const held = await positionLiquidity(r);
      if (held === 0n) throw new Error("no LP position in that range");
      const v = await priced(r).catch(() => undefined);
      const value = v ? usdOf(v, amountsOf(r, v.sp, Number(held))) : undefined;
      // Within 1% of the value (a slightly stale snapshot) closes the position; with no price an exit takes it all rather than trapping it.
      liquidity = value === undefined || usd >= value * 0.99 ? held : (held * BigInt(Math.floor((usd / value) * 1e9))) / 10n ** 9n;
      if (value !== undefined) usdNotional = Math.min(usd, value);
    }
    if (liquidity === 0n) throw new Error("amountUsd is too small for any liquidity");
    const q = await simulateSeq(await lpCalls(r, add, liquidity, add ? [MAX128, MAX128] : [0n, 0n]));
    if (!q.ok) throw new Error(q.detail);
    const quote = lpAmounts(q.ret, add);
    const bps = BigInt(slippageBps);
    const limits = quote.map((x) => (add ? x + (x * bps + 9_999n) / 10_000n : x - (x * bps) / 10_000n)) as [bigint, bigint];
    const calls = await lpCalls(r, add, liquidity, limits);
    const toks = tokensOf(r);
    const [lo, hi] = rangeOf(r).map(fmtPx);
    const amounts = limits.map((x, i) => `${formatUnits(x, toks[i].decimals)} ${toks[i].symbol}`).join(" + ");
    const approve = calls.length > 1 ? "exact approval to the liquidity router, then " : "";
    return {
      venue: "uniswap-v4",
      action: a,
      usdNotional,
      summary: `${approve}account.execute -> GuardedLiquidityRouter.${add ? "addLiquidity" : "removeLiquidity"} ${a.pair.join("/")} ${lo}-${hi} (ticks ${r.tickLower} to ${r.tickUpper}), liquidity ${liquidity}, ${add ? "pays at most" : "receives at least"} ${amounts} (${add ? "+" : "-"}${slippageBps} bps), position owned by the account, deadline +5 min`,
      payload: { ...r, kind: "lp", add, liquidity, quote, limits, maxDevBps: Math.min(vb.max_price_deviation_vs_oracle_bps, m.maxOracleDeviationBps), calls } satisfies LpPlan,
    };
  }

  /** The account's open LP positions, found from the router's events and read live from PoolManager storage. */
  async function lpPositions(): Promise<Position[]> {
    if (!lpRouter) return [];
    const logs = await pc.getLogs({ address: lpRouter, event: modifiedEvent, args: { agent: account }, fromBlock: BigInt(d.startBlock) });
    const ranges = new Map<string, { key: PoolKeyJson; tickLower: number; tickUpper: number }>();
    for (const l of logs) {
      const key = pools.find((p) => poolIdOf(p) === l.args.poolId);
      if (key && l.args.tickLower !== undefined && l.args.tickUpper !== undefined) ranges.set(`${l.args.poolId}:${l.args.tickLower}:${l.args.tickUpper}`, { key, tickLower: l.args.tickLower, tickUpper: l.args.tickUpper });
    }
    const all = await poolTokens();
    const rows: Position[] = [];
    for (const { key, tickLower, tickUpper } of ranges.values()) {
      const [t0, t1] = [key.currency0, key.currency1].map((x) => all.find((t) => same(t.address, x))!);
      // Quoted in the stablecoin when one side is one, like the simulator's ["USDC", token] pairs.
      const [a, b] = isStable(t1.symbol) && !isStable(t0.symbol) ? [t1, t0] : [t0, t1];
      const r: LpResolved = { a, b, key, poolId: poolIdOf(key), tickLower, tickUpper };
      const liquidity = await positionLiquidity(r);
      if (liquidity === 0n) continue;
      const v = await priced(r);
      const amounts = amountsOf(r, v.sp, Number(liquidity));
      const [lo, hi] = rangeOf(r).map(fmtPx);
      const inRange = tickLower <= v.tick && v.tick < tickUpper;
      const pair = `${shownSymbol(a.symbol, a.address)}/${shownSymbol(b.symbol, b.address)}`;
      for (const [i, t] of [t0, t1].entries()) {
        const sym = shownSymbol(t.symbol, t.address);
        rows.push({
          venue: "uniswap-v4",
          kind: "spot",
          label: `LP ${pair} ${lo}-${hi}${inRange ? "" : " (out of range)"}: ${sym}`,
          asset: sym,
          usd: amounts[i] * v.usd[i],
          detail: { lp: true, pair, lowerPx: lo, upperPx: hi, inRange, liquidity: liquidity.toString(), qty: amounts[i] / 10 ** t.decimals, token: t.address },
        });
      }
    }
    return rows;
  }

  return {
    id: "uniswap-v4",
    kind: "spot",
    label: "Uniswap v4 (guarded pool)",
    env: "live",
    types: ["swap", "lp-add", "lp-remove"],

    async policy(a, ctx): Promise<GateOutcome> {
      if (a.type !== "swap") return lpPolicy(a, ctx);
      const r = await resolve(a);
      if (typeof r === "string") return { pass: false, detail: r };
      const pairs = venue(ctx).pairs;
      if (!inMandate(ctx, a.tokenIn, a.tokenOut))
        return { pass: false, detail: `pair ${a.tokenIn}/${a.tokenOut} is not in the mandate`, nearest: `allowed pairs: ${pairs.map((p) => p.join("/")).join(", ")}` };
      if (a.recipient && !same(a.recipient, account)) return { pass: false, detail: `recipient ${a.recipient} is not the agent's own account (destinations are pinned)` };
      const [m, globalPaused, pairOk] = await Promise.all([
        onchain(),
        read<boolean>(d.registry, registryAbi, "globalPaused"),
        read<boolean>(d.registry, registryAbi, "isPairAllowed", [account, r.tIn.address, r.tOut.address]),
      ]);
      if (m.mandateHash !== ctx.mandateHash) return { pass: false, detail: "signed mandate file does not match the on-chain mandate hash" };
      if (!m.active) return { pass: false, detail: "on-chain mandate is not active" };
      if (globalPaused || m.paused) return { pass: false, detail: "kill switch is on: agent is paused on-chain" };
      if (!pairOk) return { pass: false, detail: `pair ${a.tokenIn}/${a.tokenOut} is not allowed in the on-chain registry` };
      return { pass: true, detail: `pair allowed on-chain, recipient pinned, mandate v${m.policyVersion} active` };
    },

    async risk(a, ctx) {
      if (a.type !== "swap") return lpRisk(a, ctx);
      const r = await resolve(a);
      if (typeof r === "string") return { pass: false, detail: r };
      let usdIn: bigint;
      try {
        usdIn = await usdValue(r.tIn, r.amountIn);
      } catch (e) {
        return { pass: false, detail: `price unavailable, failing closed: ${decodeRevert(e).reason}` };
      }
      const m = await onchain();
      const cap = capOf(ctx, m);
      if (usdIn > cap) {
        const nearest = formatUnits((r.amountIn * cap) / usdIn, r.tIn.decimals);
        return { pass: false, detail: `trade is ${fmtUsd(usdIn)}, per-trade cap is ${fmtUsd(cap)}`, nearest: `amountIn ${nearest} ${a.tokenIn} would pass the size check` };
      }
      const daily = await overDaily(m, usdIn);
      if (daily) return { pass: false, detail: daily };
      const [balance, allowance] = await Promise.all([
        read<bigint>(r.tIn.address, erc20Abi, "balanceOf", [account]),
        read<bigint>(r.tIn.address, erc20Abi, "allowance", [account, d.router]),
      ]);
      if (balance < r.amountIn) return { pass: false, detail: `balance ${formatUnits(balance, r.tIn.decimals)} ${a.tokenIn} is too low` };
      const approval = allowance >= r.amountIn ? "allowance ok" : "an exact approval will be added";
      const usd = Number(formatUnits(usdIn, 8));
      return { pass: true, detail: `${fmtUsd(usdIn)} notional within ${fmtUsd(cap)} cap; balance ok; ${approval}`, usdNotional: usd, exposureDeltaUsd: swapExposure(a.tokenIn, a.tokenOut, usd) };
    },

    async build(a, ctx): Promise<Built> {
      if (a.type !== "swap") return lpBuild(a, ctx);
      const r = await resolve(a);
      if (typeof r === "string") throw new Error(r);
      const [m, usdIn] = await Promise.all([onchain(), usdValue(r.tIn, r.amountIn)]);
      const v = venue(ctx);
      const slippageBps = Math.min(v.max_slippage_bps, m.maxSlippageBps);
      const quote = await simulateSeq(await swapCalls(r, 0n));
      if (!quote.ok) throw new Error(quote.detail);
      const quoteOut = decodeAbiParameters([{ type: "uint256" }], quote.ret)[0];
      const minOut = (quoteOut * BigInt(10_000 - slippageBps)) / 10_000n;
      const plan: SwapPlan = { ...r, kind: "swap", usdIn, quoteOut, minOut, maxDevBps: Math.min(v.max_price_deviation_vs_oracle_bps, m.maxOracleDeviationBps), calls: await swapCalls(r, minOut) };
      const via = deps.executeVia === "agent-account" ? "account.execute -> " : "";
      const approve = plan.calls.length > 1 ? `exact approval of ${a.amountIn} ${a.tokenIn}, then ` : "";
      return {
        venue: "uniswap-v4",
        action: a,
        usdNotional: Number(formatUnits(usdIn, 8)),
        summary: `${approve}${via}GuardedRouter.swap exact input, minOut ${formatUnits(minOut, r.tOut.decimals)} ${a.tokenOut} (-${slippageBps} bps), recipient pinned, deadline +5 min`,
        payload: plan,
      };
    },

    async simulate(b): Promise<SimOutcome> {
      const p = b.payload as Plan;
      const sim = await simulateSeq(p.calls);
      if (!sim.ok) return { pass: false, detail: sim.detail };
      if (p.kind === "lp") {
        const got = lpAmounts(sim.ret, p.add);
        const toks = tokensOf(p);
        const amounts = got.map((x, i) => `${formatUnits(x, toks[i].decimals)} ${toks[i].symbol}`).join(" + ");
        if (!p.add) return { pass: true, detail: `receives ${amounts}, minimums hold`, expected: { amount0: got[0].toString(), amount1: got[1].toString() } };
        let devBps: number;
        try {
          devBps = (await priced(p)).devBps;
        } catch (e) {
          return { pass: false, detail: `price unavailable, failing closed: ${decodeRevert(e).reason}` };
        }
        if (devBps > p.maxDevBps) return { pass: false, detail: `pool price is ${devBps.toFixed(0)} bps from the oracle, mandate allows ${p.maxDevBps}` };
        return { pass: true, detail: `pays ${amounts} (pool ${devBps.toFixed(1)} bps from the oracle), maximums hold`, expected: { amount0: got[0].toString(), amount1: got[1].toString() } };
      }
      const amountOut = decodeAbiParameters([{ type: "uint256" }], sim.ret)[0];
      let usdOut: bigint;
      try {
        usdOut = await usdValue(p.tOut, amountOut);
      } catch (e) {
        return { pass: false, detail: `output price unavailable, failing closed: ${decodeRevert(e).reason}` };
      }
      const devBps = usdOut < p.usdIn ? Number(((p.usdIn - usdOut) * 10_000n) / p.usdIn) : 0;
      if (devBps > p.maxDevBps) return { pass: false, detail: `quote is ${devBps} bps worse than the oracle, mandate allows ${p.maxDevBps}` };
      const out = formatUnits(amountOut, p.tOut.decimals);
      return { pass: true, detail: `receives ${out} ${p.tOut.symbol} (${devBps} bps vs oracle), minOut holds`, expected: { amountOut: out, devBps } };
    },

    async submit(b) {
      const p = b.payload as Plan;
      // Hold the queue until mined, so the next send from this key gets a fresh nonce.
      const hash = await deps.serial(async () => {
        let last: Hex = "0x";
        for (const c of p.calls) {
          last = await deps.sessionWallet.sendTransaction({ ...wrap(c), account: deps.sessionWallet.account, chain: deps.sessionWallet.chain });
          const receipt = await pc.waitForTransactionReceipt({ hash: last });
          if (receipt.status !== "success" && c !== p.calls.at(-1)) throw new Error(`approval ${last} reverted`);
        }
        return last;
      });
      return { ref: hash, txHash: hash };
    },

    async reconcile(s, b): Promise<Reconciled> {
      const p = b.payload as Plan;
      const receipt = await pc.getTransactionReceipt({ hash: s.txHash as Hex });
      if (receipt.status !== "success") {
        const last = wrap(p.calls.at(-1)!);
        try {
          await pc.call({ account: deps.sessionWallet.account, ...last, blockNumber: receipt.blockNumber - 1n });
          return { pass: false, detail: "reverted on-chain (could not reproduce the reason)" };
        } catch (e) {
          const r = decodeRevert(e);
          return { pass: false, detail: `reverted on-chain in ${r.layer}: ${r.reason}` };
        }
      }
      if (p.kind === "lp") {
        const events = parseEventLogs({ abi: lpRouterAbi, logs: receipt.logs, eventName: "LiquidityModified" }) as unknown as {
          address: Address;
          args: { agent: Address; poolId: Hex; tickLower: number; tickUpper: number; liquidityDelta: bigint; amount0: bigint; amount1: bigint };
        }[];
        const delta = p.add ? p.liquidity : -p.liquidity;
        const ev = events.find((e) => same(e.address, lpRouter!) && same(e.args.agent, account) && e.args.poolId === p.poolId && e.args.tickLower === p.tickLower && e.args.tickUpper === p.tickUpper && e.args.liquidityDelta === delta);
        if (!ev) return { pass: false, detail: "no LiquidityModified event from the guarded liquidity router for the account's position" };
        const got = p.add ? [-ev.args.amount0, -ev.args.amount1] : [ev.args.amount0, ev.args.amount1];
        const toks = tokensOf(p);
        const amounts = got.map((x, i) => `${formatUnits(x, toks[i].decimals)} ${toks[i].symbol}`).join(" + ");
        if (got.some((x, i) => (p.add ? x > p.limits[i] : x < p.limits[i]))) return { pass: false, detail: `${p.add ? "paid" : "received"} ${amounts}, outside the planned limits` };
        const [lo, hi] = rangeOf(p).map(fmtPx);
        return {
          pass: true,
          detail: `${p.add ? "added" : "removed"} liquidity ${p.liquidity} in ${lo}-${hi}: ${p.add ? "paid" : "received"} ${amounts}`,
          fill: { liquidity: p.liquidity.toString(), lowerPx: lo, upperPx: hi, amount0: formatUnits(got[0], toks[0].decimals), token0: toks[0].symbol, amount1: formatUnits(got[1], toks[1].decimals), token1: toks[1].symbol },
        };
      }
      const events = parseEventLogs({ abi: routerAbi, logs: receipt.logs, eventName: "Swapped" }) as unknown as { address: Address; args: { agent: Address; amountOut: bigint; recipient: Address } }[];
      const ev = events.find((e) => same(e.address, d.router) && same(e.args.agent, account));
      if (!ev) return { pass: false, detail: "no Swapped event from the guarded router for this account" };
      if (!same(ev.args.recipient, account)) return { pass: false, detail: `output went to ${ev.args.recipient}, not the account` };
      if (ev.args.amountOut < p.minOut) return { pass: false, detail: `received ${ev.args.amountOut}, below minOut ${p.minOut}` };
      const out = formatUnits(ev.args.amountOut, p.tOut.decimals);
      const driftBps = p.quoteOut > 0n ? Number(((p.quoteOut - ev.args.amountOut) * 10_000n) / p.quoteOut) : 0;
      return { pass: true, detail: `filled ${out} ${p.tOut.symbol}, ${driftBps} bps vs simulation`, fill: { amountIn: formatUnits(p.amountIn, p.tIn.decimals), amountOut: out, tokenOut: p.tOut.symbol, driftBps } };
    },

    async snapshot(): Promise<VenueSnapshot> {
      const base = { venue: "uniswap-v4" as const, env: "live" as const, label: "Uniswap v4 spot" };
      try {
        const wallet = await Promise.all(
          (await poolTokens()).map(async (t) => {
            const qty = await read<bigint>(t.address, erc20Abi, "balanceOf", [account]);
            const usd = Number(formatUnits(await usdValue(t, qty), 8));
            const sym = shownSymbol(t.symbol, t.address);
            return { venue: "uniswap-v4" as const, kind: "spot" as const, label: sym, asset: sym, usd, detail: { qty: formatUnits(qty, t.decimals), token: t.address } };
          }),
        );
        const positions = [...wallet, ...(await lpPositions())];
        return { ...base, positions, equityUsd: positions.reduce((s, p) => s + p.usd, 0) };
      } catch (e) {
        return { ...base, positions: [], error: decodeRevert(e).reason };
      }
    },

    // Removing liquidity only returns the account's own tokens, like repay.
    riskReducing: (a) => a.type === "lp-remove",
  };
}
