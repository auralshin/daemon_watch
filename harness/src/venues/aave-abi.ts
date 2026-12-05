// Hand-written Aave ABIs (v4 is BUSL: never vendor their files) and the lending adapter core both versions plug into.
// A new lending venue only needs a LendingDriver: reads, calldata and receipt events.
import {
  BaseError,
  decodeErrorResult,
  encodeFunctionData,
  formatUnits,
  isAddress,
  isAddressEqual,
  maxUint256,
  parseAbi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from "viem";
import type { ActorContext, GateOutcome, LendingAction, Position, VenueAdapter, VenueSnapshot } from "../core/types.ts";
import { healthFactor, maxAdditionalBorrowUsd, maxWithdrawUsd } from "../core/lending-math.ts";
import { shownSymbol } from "./tokens.ts";

// ---------- ABIs ----------
export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function symbol() view returns (string)",
]);
export const agentAccountAbi = parseAbi(["function execute(address target, uint256 value, bytes data) returns (bytes)"]);

export const v3PoolAbi = parseAbi([
  "function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
  "function withdraw(address asset, uint256 amount, address to) returns (uint256)",
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
  "function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) returns (uint256)",
  "function setUserUseReserveAsCollateral(address asset, bool useAsCollateral)",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "function getUserEMode(address user) view returns (uint256)",
  "function getVirtualUnderlyingBalance(address asset) view returns (uint128)",
  "function ADDRESSES_PROVIDER() view returns (address)",
  "event Supply(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode)",
  "event Withdraw(address indexed reserve, address indexed user, address indexed to, uint256 amount)",
  "event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)",
  "event Repay(address indexed reserve, address indexed user, address indexed repayer, uint256 amount, bool useATokens)",
]);
export const v3ProviderAbi = parseAbi(["function getPriceOracle() view returns (address)", "function getPoolDataProvider() view returns (address)"]);
export const v3OracleAbi = parseAbi(["function getAssetPrice(address asset) view returns (uint256)"]);
export const v3DataProviderAbi = parseAbi([
  "function getReserveConfigurationData(address asset) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)",
  "function getReserveCaps(address asset) view returns (uint256 borrowCap, uint256 supplyCap)",
  "function getPaused(address asset) view returns (bool)",
  "function getATokenTotalSupply(address asset) view returns (uint256)",
  "function getTotalDebt(address asset) view returns (uint256)",
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)",
  "function getAllReservesTokens() view returns ((string symbol, address tokenAddress)[])",
]);

// Same getUserAccountData selector as v3, different layout: keep the ABIs apart.
export const v4SpokeAbi = parseAbi([
  "function supply(uint256 reserveId, uint256 amount, address onBehalfOf) returns (uint256, uint256)",
  "function withdraw(uint256 reserveId, uint256 amount, address onBehalfOf) returns (uint256, uint256)",
  "function borrow(uint256 reserveId, uint256 amount, address onBehalfOf) returns (uint256, uint256)",
  "function repay(uint256 reserveId, uint256 amount, address onBehalfOf) returns (uint256, uint256)",
  "function setUsingAsCollateral(uint256 reserveId, bool usingAsCollateral, address onBehalfOf)",
  "function getUserAccountData(address user) view returns ((uint256 riskPremium, uint256 avgCollateralFactor, uint256 healthFactor, uint256 totalCollateralValue, uint256 totalDebtValueRay, uint256 activeCollateralCount, uint256 borrowCount))",
  "function getReserveCount() view returns (uint256)",
  "function getReserve(uint256 reserveId) view returns ((address underlying, address hub, uint16 assetId, uint8 decimals, uint24 collateralRisk, uint8 flags, uint32 dynamicConfigKey))",
  "function getDynamicReserveConfig(uint256 reserveId, uint32 key) view returns ((uint16 collateralFactor, uint32 maxLiquidationBonus, uint16 liquidationFee))",
  "function getUserSuppliedAssets(uint256 reserveId, address user) view returns (uint256)",
  "function getUserTotalDebt(uint256 reserveId, address user) view returns (uint256)",
  "function getUserReserveStatus(uint256 reserveId, address user) view returns (bool collateral, bool borrowing)",
  "function ORACLE() view returns (address)",
  "event Supply(uint256 indexed reserveId, address indexed caller, address indexed user, uint256 suppliedShares, uint256 suppliedAmount)",
  "event Withdraw(uint256 indexed reserveId, address indexed caller, address indexed user, uint256 suppliedShares, uint256 suppliedAmount)",
  "event Borrow(uint256 indexed reserveId, address indexed caller, address indexed user, uint256 drawnShares, uint256 drawnAmount)",
  "event Repay(uint256 indexed reserveId, address indexed caller, address indexed user, uint256 drawnShares, uint256 totalAmountRepaid, (int256 sharesDelta, int256 offsetRayDelta, uint256 restoredPremiumRay) premiumDelta)",
]);
export const v4OracleAbi = parseAbi(["function getReservePrice(uint256 reserveId) view returns (uint256)"]);
export const v4HubAbi = parseAbi([
  "function getSpokeConfig(uint256 assetId, address spoke) view returns ((uint40 addCap, uint40 drawCap, uint24 riskPremiumThreshold, bool active, bool halted))",
  "function getSpokeAddedAssets(uint256 assetId, address spoke) view returns (uint256)",
  "function getSpokeTotalOwed(uint256 assetId, address spoke) view returns (uint256)",
  "function getAssetLiquidity(uint256 assetId) view returns (uint256)",
]);

/** v3.4+ custom errors and v4 Spoke errors (all parameterless, selectors verified), for readable simulate failures. */
export const aaveErrorsAbi = parseAbi([
  "error InvalidAmount()",
  "error ReserveInactive()",
  "error ReservePaused()",
  "error ReserveFrozen()",
  "error BorrowingNotEnabled()",
  "error SupplyCapExceeded()",
  "error BorrowCapExceeded()",
  "error HealthFactorLowerThanLiquidationThreshold()",
  "error CollateralCannotCoverNewBorrow()",
  "error LtvValidationFailed()",
  "error NotEnoughAvailableUserBalance()",
  "error InvalidInterestRateModeSelected()",
  "error NoDebtOfSelectedType()",
  "error NoExplicitAmountToRepayOnBehalf()",
  "error ReserveNotListed()",
  "error ReserveNotBorrowable()",
  "error HealthFactorBelowThreshold()",
  "error ReserveNotEnabledAsCollateral()",
  "error ReserveNotSupplied()",
  "error ReserveNotBorrowed()",
  "error Unauthorized()",
  "error MaximumUserReservesExceeded()",
  "error NotAllowed()",
]);

// ---------- driver contract ----------
export type LendingDeps = {
  publicClient: PublicClient;
  sessionWallet: WalletClient;
  /** Owner of the positions: the AgentAccount, or the funded EOA itself when executeVia is "direct". */
  account: Address;
  deployment: { aaveV3Pool: Address; aaveV4Spoke: Address };
  executeVia: "agent-account" | "direct";
  /** One send at a time per key, held until mined (E1's queue), so nonces never collide across venues. */
  serial?: <T>(fn: () => Promise<T>) => Promise<T>;
};

/** Protocol account totals: USD as floats (risk numbers), HF as the protocol's raw WAD. */
export type AccountTotals = { collateralUsd: number; debtUsd: number; weightedUsd: number; borrowCapacityUsd: number; hfWad: bigint; blocker?: string };

export type ReserveView = {
  decimals: number;
  priceUsd: number;
  /** v3 liquidation threshold, or the v4 collateral factor of the latest dynamic key, in bps. */
  factorBps: number;
  active: boolean;
  paused: boolean;
  frozen: boolean;
  borrowable: boolean;
  collateralAllowed: boolean;
  /** Raw units left under the supply / borrow cap; null when uncapped. */
  supplyRoom: bigint | null;
  borrowRoom: bigint | null;
  /** Raw units the reserve can pay out to a borrow or withdraw. */
  liquidity: bigint;
  supplied: bigint;
  debt: bigint;
  collateral: boolean;
};

export type LendingType = LendingAction["type"];

export type LendingDriver = {
  id: "aave-v3" | "aave-v4";
  label: string;
  /** Pool or Spoke: the call target and the token spender. */
  target: Address;
  /** Parameters this driver pins in every call, for the policy detail. */
  pins: string;
  /** Calldata for target.getUserAccountData(account). */
  accountCall: Hex;
  decodeAccount(data: Hex): AccountTotals;
  readAccount(): Promise<AccountTotals>;
  reserve(asset: Address): Promise<ReserveView>;
  /** The underlying of the one listed reserve whose on-chain symbol is exactly `symbol` (a mandate symbol); throws on none or several. */
  find(symbol: string): Promise<Address>;
  /** Listed reserves the account supplies or owes, with their on-chain symbols (untrusted text). */
  held(): Promise<{ asset: Address; symbol: string }[]>;
  encode(a: { type: LendingType; asset: Address; amount: bigint; enabled: boolean }): Promise<Hex>;
  /** Amount from the receipt event proving this action for the account, or undefined if none. */
  eventAmount(logs: readonly Log[], type: Exclude<LendingType, "collateral">, asset: Address): Promise<bigint | undefined>;
};

// ---------- helpers ----------
const TYPES = ["supply", "withdraw", "borrow", "repay", "collateral"] as const;
const HF_HAIRCUT = 1e-4; // headroom for HF limits: protocol rounding and interest accrued between gates 4 and 6

/** The protocols report uint max for "no debt". */
export const hfNumber = (wad: bigint): number => (wad >= maxUint256 / 2n ? Number.POSITIVE_INFINITY : Number(wad) / 1e18);
export const hfText = (hf: number): string => (Number.isFinite(hf) ? hf.toFixed(4) : "no debt");
const usdText = (n: number) => `$${n.toFixed(2)}`;

/** Σ(collateral × factor), matched to the protocol's own HF whenever there is debt. */
export const weightedUsd = (hfWad: bigint, debtUsd: number, noDebtWeighted: number): number =>
  debtUsd > 0 ? hfNumber(hfWad) * debtUsd : noDebtWeighted;

/** Raw units under a whole-token cap, keeping 0.5% back because interest grows usage between gates. */
export const capRoom = (capWhole: bigint, decimals: number, used: bigint): bigint => {
  const room = (capWhole * 10n ** BigInt(decimals) * 995n) / 1000n - used;
  return room > 0n ? room : 0n;
};

/** Whole-unit decimal string to raw units; undefined when it has more decimals than the token. */
export function toRaw(amount: string, decimals: number): bigint | undefined {
  const [int, frac = ""] = amount.split(".");
  return frac.length > decimals ? undefined : BigInt(int + frac.padEnd(decimals, "0"));
}

/** Rounded down so a limit is never overstated; non-positive or NaN gives 0 (fail closed). */
function usdToRaw(usd: number, r: ReserveView, haircut = 0): bigint {
  if (usd === Number.POSITIVE_INFINITY) return maxUint256;
  if (!(usd > 0)) return 0n;
  return BigInt(Math.floor((usd / r.priceUsd) * (1 - haircut) * 10 ** r.decimals));
}
const usdOf = (raw: bigint, r: ReserveView) => Number(formatUnits(raw, r.decimals)) * r.priceUsd;
/** At most 6 decimals, rounded down, so a suggested amount stays inside the limit; undefined when that is zero. */
function nearestText(raw: bigint, decimals: number): string | undefined {
  const shown = raw - (raw % 10n ** BigInt(Math.max(0, decimals - 6)));
  return shown > 0n ? formatUnits(shown, decimals) : undefined;
}

/** Relative check with an absolute floor; both "no debt" counts as equal. */
export function withinTolerance(a: number, b: number, rel: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return a === b;
  return Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b)) + 1e-12;
}

function closedReason(r: ReserveView, type: LendingType, enabled: boolean): string | undefined {
  if (!r.active) return "inactive";
  if (r.paused) return "paused";
  const entering = type === "supply" || type === "borrow" || (type === "collateral" && enabled);
  if (entering && r.frozen) return "frozen";
  if (type === "borrow" && !r.borrowable) return "not borrowable";
  if (type === "collateral" && enabled && !r.collateralAllowed) return "not usable as collateral";
  return undefined;
}

function revertName(data: Hex | undefined): string {
  if (!data || data === "0x") return "reverted without a reason";
  try {
    const e = decodeErrorResult({ abi: aaveErrorsAbi, data });
    return e.errorName;
  } catch {
    return `reverted with ${data.slice(0, 10)}`;
  }
}

const missingMethod = (e: unknown) =>
  e instanceof BaseError &&
  !!e.walk((x) => (x as { code?: number }).code === -32601 || /method .*(not found|not supported|does not exist|not available)/i.test((x as Error).message ?? ""));

type Call = { to: Address; data: Hex };
type Payload = { calls: Call[]; asset: Address; decimals: number; amount: bigint; max: boolean; simHfWad?: bigint };

// ---------- the shared adapter ----------
export function createLendingAdapter(driver: LendingDriver, deps: LendingDeps): VenueAdapter<LendingAction> {
  const pc = deps.publicClient;
  const me = deps.account;
  const account = () => driver.readAccount();
  const venueCfg = (ctx: ActorContext) => {
    const cfg = ctx.mandate.venues[driver.id];
    if (!cfg) throw new Error(`${driver.id} is not in the mandate`);
    return cfg;
  };
  // Simulate from the same key that signs, so gate 6 exercises the real path.
  const sender = (): Address => {
    const from = deps.sessionWallet.account?.address;
    if (!from) throw new Error("session wallet has no account");
    if (deps.executeVia === "direct" && !isAddressEqual(from, me)) throw new Error(`direct mode needs the session key to be the account ${me}`);
    return from;
  };
  const wrap = (c: Call): Call =>
    deps.executeVia === "agent-account" ? { to: me, data: encodeFunctionData({ abi: agentAccountAbi, functionName: "execute", args: [c.to, 0n, c.data] }) } : c;
  const risky = (a: LendingAction) => a.type === "borrow" || a.type === "withdraw" || (a.type === "collateral" && !a.enabled);
  const fail = (detail: string, nearest?: string): GateOutcome => (nearest ? { pass: false, detail, nearest } : { pass: false, detail });

  return {
    id: driver.id,
    kind: "lending",
    label: driver.label,
    env: "live",
    types: TYPES,

    async policy(a, ctx) {
      const cfg = ctx.mandate.venues[driver.id];
      if (!cfg) return fail(`${driver.id} is not in the mandate`);
      if (a.onBehalfOf !== undefined && !(isAddress(a.onBehalfOf, { strict: false }) && isAddressEqual(a.onBehalfOf, me)))
        return fail(`onBehalfOf ${a.onBehalfOf} is not the agent account ${me}; positions and debt never leave the account`);
      if (a.amount === "max" && a.type !== "withdraw" && a.type !== "repay") return fail(`"max" is accepted only for withdraw and repay`);
      if (a.type === "collateral" && typeof a.enabled !== "boolean") return fail("collateral needs enabled: true or false");
      if (a.type !== "collateral" && a.amount !== "max" && !/[1-9]/.test(a.amount)) return fail("amount must be above zero");
      const list = a.type === "borrow" || a.type === "repay" ? cfg.borrow : cfg.supply;
      if (!list.includes(a.asset)) return fail(`${a.asset} is not allowed for ${a.type} on ${driver.id}; mandate allows ${list.join(", ") || "none"}`);
      return { pass: true, detail: `${a.type} ${a.asset} is in the mandate; funds and debt stay with ${me}${driver.pins}` };
    },

    async risk(a, ctx) {
      const cfg = venueCfg(ctx);
      const floor = cfg.min_health_factor;
      const [acct, r] = await Promise.all([account(), driver.find(a.asset).then((x) => driver.reserve(x))]);
      if (!(r.priceUsd > 0)) throw new Error(`no oracle price for ${a.asset}`);
      const closed = closedReason(r, a.type, a.enabled === true);
      if (closed) return fail(`${a.asset} reserve is ${closed} on ${driver.label}`);
      const legs = [{ usd: acct.weightedUsd, factorBps: 10_000 }];
      const hfNow = healthFactor(legs, acct.debtUsd);
      if (acct.blocker && (a.type === "borrow" || (risky(a) && acct.debtUsd > 0))) return fail(acct.blocker);

      if (a.type === "collateral") {
        if (a.enabled === r.collateral) return { pass: true, detail: `${a.asset} collateral is already ${a.enabled ? "on" : "off"}`, usdNotional: 0 };
        if (r.supplied === 0n) return fail(`nothing supplied in ${a.asset}`);
        const delta = (a.enabled ? 1 : -1) * usdOf(r.supplied, r);
        const post = healthFactor([...legs, { usd: delta, factorBps: r.factorBps }], acct.debtUsd);
        if (!a.enabled && post < floor) return fail(`turning ${a.asset} collateral off would leave HF ${hfText(post)}, below the floor ${floor}; repay first`);
        return { pass: true, detail: `${a.enabled ? "enable" : "disable"} ${a.asset} collateral: HF ${hfText(hfNow)} -> ${hfText(post)} (floor ${floor})`, usdNotional: 0 };
      }

      const raw = a.amount === "max" ? (a.type === "withdraw" ? r.supplied : r.debt) : toRaw(a.amount, r.decimals);
      if (raw === undefined) return fail(`${a.asset} has ${r.decimals} decimals; ${a.amount} has more`);
      if (a.type === "withdraw" && r.supplied === 0n) return fail(`nothing supplied in ${a.asset}`);
      if (a.type === "repay" && r.debt === 0n) return fail(`no ${a.asset} debt to repay`);
      const moved = a.type === "repay" && raw > r.debt ? r.debt : raw;
      const usd = usdOf(moved, r);

      const limits: [string, bigint][] = [[`max_trade_usd ${usdText(cfg.max_trade_usd)}`, usdToRaw(cfg.max_trade_usd, r)]];
      let post = hfNow;
      if (a.type === "supply") {
        if (r.supplyRoom !== null) limits.push(["supply cap headroom", r.supplyRoom]);
        post = healthFactor([...legs, { usd, factorBps: r.collateral ? r.factorBps : 0 }], acct.debtUsd);
      } else if (a.type === "withdraw") {
        limits.push(["supplied balance", r.supplied], ["reserve liquidity", r.liquidity]);
        const factor = r.collateral ? r.factorBps : 0;
        limits.push([`HF floor ${floor}`, usdToRaw(maxWithdrawUsd(legs, acct.debtUsd, floor, factor), r, HF_HAIRCUT)]);
        post = healthFactor([...legs, { usd: -usd, factorBps: factor }], acct.debtUsd);
      } else if (a.type === "borrow") {
        limits.push(
          [`HF floor ${floor}`, usdToRaw(maxAdditionalBorrowUsd(legs, acct.debtUsd, floor), r, HF_HAIRCUT)],
          [`max_borrow_usd ${usdText(cfg.max_borrow_usd)} (debt now ${usdText(acct.debtUsd)})`, usdToRaw(cfg.max_borrow_usd - acct.debtUsd, r)],
          ["protocol borrow capacity", usdToRaw(acct.borrowCapacityUsd, r, HF_HAIRCUT)],
          ["reserve liquidity", r.liquidity],
        );
        if (r.borrowRoom !== null) limits.push(["borrow cap headroom", r.borrowRoom]);
        post = healthFactor(legs, acct.debtUsd + usd);
      } else {
        post = healthFactor(legs, Math.max(0, acct.debtUsd - usd));
      }

      const [name, room] = limits.reduce((m, l) => (l[1] < m[1] ? l : m));
      if (moved > room) {
        const hint = a.type === "borrow" && acct.weightedUsd === 0 ? "; no collateral is enabled: supply an asset and turn its collateral on first" : "";
        return fail(`${a.type} ${formatUnits(moved, r.decimals)} ${a.asset} (${usdText(usd)}) is over the ${name}: at most ${formatUnits(room, r.decimals)}${hint}`, nearestText(room, r.decimals));
      }
      return { pass: true, detail: `${a.type} ${formatUnits(moved, r.decimals)} ${a.asset} (${usdText(usd)}): HF ${hfText(hfNow)} -> ${hfText(post)} (floor ${floor})`, usdNotional: usd };
    },

    async build(a) {
      const asset = await driver.find(a.asset);
      const r = await driver.reserve(asset);
      const max = a.amount === "max";
      const raw = a.type === "collateral" ? 0n : max ? maxUint256 : toRaw(a.amount, r.decimals);
      if (raw === undefined) throw new Error(`${a.asset} has ${r.decimals} decimals; ${a.amount} has more`);
      // repay "max" pulls the debt at mine time: approve 1 bp over today's debt to cover interest until then
      const pull = a.type === "supply" ? raw : a.type === "repay" ? (max ? r.debt + r.debt / 10_000n + 1n : raw) : 0n;
      const calls: Call[] = [];
      if (pull > 0n) {
        const allowance = await pc.readContract({ address: asset, abi: erc20Abi, functionName: "allowance", args: [me, driver.target] });
        if (allowance < pull) {
          // USDT-style tokens refuse a change from one non-zero allowance to another
          if (allowance > 0n) calls.push({ to: asset, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [driver.target, 0n] }) });
          calls.push({ to: asset, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [driver.target, pull] }) });
        }
      }
      calls.push({ to: driver.target, data: await driver.encode({ type: a.type, asset, amount: raw, enabled: a.enabled === true }) });
      const shown = a.type === "collateral" ? "" : max ? "max " : `${a.amount} `;
      const moved = max ? (a.type === "withdraw" ? r.supplied : r.debt) : raw;
      const payload: Payload = { calls: calls.map(wrap), asset, decimals: r.decimals, amount: raw, max };
      return {
        venue: driver.id,
        action: a,
        usdNotional: a.type === "collateral" ? 0 : usdOf(moved, r),
        summary: `${calls.length > 1 ? "exact approval, then " : ""}${a.type === "collateral" ? `${a.enabled ? "enable" : "disable"} collateral` : a.type} ${shown}${a.asset} on ${driver.label}${deps.executeVia === "agent-account" ? " via AgentAccount.execute" : ""}`,
        payload,
      };
    },

    async simulate(b, ctx) {
      const p = b.payload as Payload;
      const a = b.action as LendingAction;
      const cfg = venueCfg(ctx);
      const from = sender();
      let results;
      try {
        ({ results } = await pc.simulateCalls({ account: from, calls: [...p.calls, { to: driver.target, data: driver.accountCall }] }));
      } catch (e) {
        if (!missingMethod(e)) throw e;
        if (p.calls.length > 1) return { pass: false, detail: "node lacks eth_simulateV1 and this action needs an approval first; failing closed" };
        await pc.call({ account: from, to: p.calls[0].to, data: p.calls[0].data });
        return { pass: true, detail: "eth_call only (node lacks eth_simulateV1): the call succeeds; post-trade HF was projected at gate 4" };
      }
      const failed = results.findIndex((x) => x.status !== "success");
      if (failed >= 0) return { pass: false, detail: `call ${failed + 1} of ${p.calls.length} would revert: ${revertName(results[failed].data)}` };
      const post = driver.decodeAccount(results[results.length - 1].data);
      p.simHfWad = post.hfWad;
      const hf = hfNumber(post.hfWad);
      const floorWad = BigInt(Math.round(cfg.min_health_factor * 1e6)) * 10n ** 12n;
      if (risky(a) && post.hfWad < floorWad) return { pass: false, detail: `simulated HF ${hfText(hf)} is below the floor ${cfg.min_health_factor}` };
      if (a.type === "borrow" && post.debtUsd > cfg.max_borrow_usd) return { pass: false, detail: `simulated debt ${usdText(post.debtUsd)} is over max_borrow_usd ${usdText(cfg.max_borrow_usd)}` };
      return {
        pass: true,
        detail: `simulated ${p.calls.length} call(s) from ${from}: HF ${hfText(hf)}, debt ${usdText(post.debtUsd)}`,
        expected: { healthFactor: hfText(hf), debtUsd: Number(post.debtUsd.toFixed(2)), collateralUsd: Number(post.collateralUsd.toFixed(2)) },
      };
    },

    async submit(b) {
      const p = b.payload as Payload;
      const w = deps.sessionWallet;
      const account = w.account;
      if (!account) throw new Error("session wallet has no account");
      const run = deps.serial ?? ((fn) => fn());
      const hashes = await run(async () => {
        const out: Hex[] = [];
        for (const [i, c] of p.calls.entries()) {
          const hash = await w.sendTransaction({ account, chain: w.chain, to: c.to, data: c.data });
          out.push(hash);
          // Approvals must land before the action; the action's own status is judged in reconcile.
          const { status } = await pc.waitForTransactionReceipt({ hash });
          if (status !== "success" && i < p.calls.length - 1) throw new Error(`approval ${hash} reverted`);
        }
        return out;
      });
      return { ref: hashes.join(","), txHash: hashes[hashes.length - 1] };
    },

    async reconcile(s, b) {
      const p = b.payload as Payload;
      const a = b.action as LendingAction;
      if (!s.txHash) return { pass: false, detail: "no transaction hash" };
      const rc = await pc.waitForTransactionReceipt({ hash: s.txHash as Hex });
      if (rc.status !== "success") return { pass: false, detail: `transaction ${s.txHash} reverted on-chain` };
      const [post, r] = await Promise.all([account(), driver.reserve(p.asset)]);
      const fill: Record<string, string | number> = { asset: a.asset };
      if (a.type === "collateral") {
        if (r.collateral !== a.enabled) return { pass: false, detail: `${a.asset} collateral is ${r.collateral ? "on" : "off"} after the transaction, expected ${a.enabled ? "on" : "off"}` };
      } else {
        const got = await driver.eventAmount(rc.logs, a.type, p.asset);
        if (got === undefined) return { pass: false, detail: `no ${a.type} event for ${me} in ${s.txHash}` };
        const diff = got > p.amount ? got - p.amount : p.amount - got;
        const amountOk = p.max ? got > 0n : a.type === "repay" ? got > 0n && got <= p.amount : diff <= 2n;
        if (!amountOk) return { pass: false, detail: `event amount ${formatUnits(got, p.decimals)} does not match the built ${formatUnits(p.amount, p.decimals)}` };
        fill.amount = formatUnits(got, p.decimals);
      }
      const hf = hfNumber(post.hfWad);
      if (p.simHfWad !== undefined && !withinTolerance(hf, hfNumber(p.simHfWad), 1e-3))
        return { pass: false, detail: `HF ${hfText(hf)} is more than 0.1% from the simulated ${hfText(hfNumber(p.simHfWad))}` };
      fill.healthFactor = hfText(hf);
      fill.debtUsd = Number(post.debtUsd.toFixed(2));
      return { pass: true, detail: `${a.type} ${a.asset} confirmed on ${driver.label}: HF ${hfText(hf)}${p.simHfWad === undefined ? "" : " (within 0.1% of simulation)"}`, fill };
    },

    async snapshot(): Promise<VenueSnapshot> {
      try {
        const [acct, held] = await Promise.all([account(), driver.held()]);
        const rs = await Promise.all(held.map((h) => driver.reserve(h.asset)));
        const positions: Position[] = [];
        held.forEach((h, i) => {
          const r = rs[i];
          const sym = shownSymbol(h.symbol, h.asset);
          const base = { venue: driver.id, kind: "lending" as const, asset: sym };
          const detail = (raw: bigint) => ({ amount: formatUnits(raw, r.decimals), priceUsd: r.priceUsd, collateral: r.collateral });
          if (r.supplied > 0n) positions.push({ ...base, label: `${sym} supplied`, usd: usdOf(r.supplied, r), detail: detail(r.supplied) });
          if (r.debt > 0n) positions.push({ ...base, label: `${sym} debt`, usd: -usdOf(r.debt, r), detail: detail(r.debt) });
        });
        return { venue: driver.id, env: "live", label: driver.label, positions, healthFactor: hfNumber(acct.hfWad), equityUsd: positions.reduce((s, x) => s + x.usd, 0) };
      } catch (e) {
        return { venue: driver.id, env: "live", label: driver.label, positions: [], error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
      }
    },

    // A fresh read: a cached "no debt" goes stale once a borrow fills; a failed read counts as debt.
    riskReducing: (a) =>
      a.type === "repay" || (a.type === "withdraw" && account().then((t) => !Number.isFinite(hfNumber(t.hfWad)), () => false)),
  };
}

