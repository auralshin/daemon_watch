// Aave v3 Core Pool. Revision 12 on the fork is past the researched map, so only the common ABI plus
// getVirtualUnderlyingBalance is used, and any read that fails stops the action (fail closed).
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, isAddressEqual, type Address, type Hex } from "viem";
import type { LendingAction, VenueAdapter } from "../core/types.ts";
import {
  capRoom,
  createLendingAdapter,
  v3DataProviderAbi,
  v3OracleAbi,
  v3PoolAbi,
  v3ProviderAbi,
  weightedUsd,
  type AccountTotals,
  type LendingDeps,
  type LendingDriver,
} from "./aave-abi.ts";

const VARIABLE = 2n;
const EVENTS = { supply: "Supply", withdraw: "Withdraw", borrow: "Borrow", repay: "Repay" } as const;

export function createAaveV3Adapter(deps: LendingDeps): VenueAdapter<LendingAction> {
  const pc = deps.publicClient;
  const pool = deps.deployment.aaveV3Pool;
  const me = deps.account;

  let periphery: Promise<{ oracle: Address; data: Address }> | undefined;
  const resolve = () =>
    (periphery ??= (async () => {
      const provider = await pc.readContract({ address: pool, abi: v3PoolAbi, functionName: "ADDRESSES_PROVIDER" });
      const [oracle, data] = await Promise.all([
        pc.readContract({ address: provider, abi: v3ProviderAbi, functionName: "getPriceOracle" }),
        pc.readContract({ address: provider, abi: v3ProviderAbi, functionName: "getPoolDataProvider" }),
      ]);
      return { oracle, data };
    })().catch((e) => {
      periphery = undefined;
      throw e;
    }));

  // The protocol's own reserve list is the catalogue: listings are governance-controlled, cached for the process.
  let listing: Promise<readonly { symbol: string; tokenAddress: Address }[]> | undefined;
  const listed = () =>
    (listing ??= resolve()
      .then(({ data }) => pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getAllReservesTokens" }))
      .catch((e) => {
        listing = undefined;
        throw e;
      }));

  const decodeAccount = (data: Hex): AccountTotals => {
    const [coll, debt, avail, lt, , hf] = decodeFunctionResult({ abi: v3PoolAbi, functionName: "getUserAccountData", data });
    const collateralUsd = Number(coll) / 1e8;
    const debtUsd = Number(debt) / 1e8;
    return { collateralUsd, debtUsd, weightedUsd: weightedUsd(hf, debtUsd, (collateralUsd * Number(lt)) / 10_000), borrowCapacityUsd: Number(avail) / 1e8, hfWad: hf };
  };
  const accountCall = encodeFunctionData({ abi: v3PoolAbi, functionName: "getUserAccountData", args: [me] });

  const driver: LendingDriver = {
    id: "aave-v3",
    label: "Aave v3 Core",
    target: pool,
    pins: " (variable rate, referral 0)",
    accountCall,
    decodeAccount,

    async readAccount() {
      const [res, emode] = await Promise.all([
        pc.call({ to: pool, data: accountCall }),
        pc.readContract({ address: pool, abi: v3PoolAbi, functionName: "getUserEMode", args: [me] }),
      ]);
      if (!res.data) throw new Error("getUserAccountData returned no data");
      const t = decodeAccount(res.data);
      // eMode swaps in category thresholds that the projection does not model
      return emode === 0n ? t : { ...t, blocker: `account is in eMode ${emode}; the harness only models eMode 0` };
    },

    async reserve(asset) {
      const { oracle, data } = await resolve();
      const [cfg, paused, caps, supplied, owed, liquidity, price, user] = await Promise.all([
        pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getReserveConfigurationData", args: [asset] }),
        pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getPaused", args: [asset] }),
        pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getReserveCaps", args: [asset] }),
        pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getATokenTotalSupply", args: [asset] }),
        pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getTotalDebt", args: [asset] }),
        pc.readContract({ address: pool, abi: v3PoolAbi, functionName: "getVirtualUnderlyingBalance", args: [asset] }),
        pc.readContract({ address: oracle, abi: v3OracleAbi, functionName: "getAssetPrice", args: [asset] }),
        pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getUserReserveData", args: [asset, me] }),
      ]);
      const [dec, ltv, lt, , , usableAsCollateral, borrowingEnabled, , isActive, isFrozen] = cfg;
      const [borrowCap, supplyCap] = caps;
      const decimals = Number(dec);
      return {
        decimals,
        priceUsd: Number(price) / 1e8,
        factorBps: Number(lt),
        active: isActive,
        paused,
        frozen: isFrozen,
        borrowable: borrowingEnabled,
        collateralAllowed: usableAsCollateral && ltv > 0n,
        supplyRoom: supplyCap === 0n ? null : capRoom(supplyCap, decimals, supplied),
        borrowRoom: borrowCap === 0n ? null : capRoom(borrowCap, decimals, owed),
        liquidity,
        supplied: user[0],
        debt: user[1] + user[2],
        collateral: user[8],
      };
    },

    async find(symbol) {
      const hits = (await listed()).filter((t) => t.symbol === symbol);
      if (hits.length !== 1) throw new Error(`${symbol} matches ${hits.length} reserves on Aave v3 Core; refusing to guess`);
      return hits[0].tokenAddress;
    },

    async held() {
      const [{ data }, all] = await Promise.all([resolve(), listed()]);
      const rows = await Promise.all(all.map((t) => pc.readContract({ address: data, abi: v3DataProviderAbi, functionName: "getUserReserveData", args: [t.tokenAddress, me] })));
      return all.filter((_, i) => rows[i][0] > 0n || rows[i][1] > 0n || rows[i][2] > 0n).map((t) => ({ asset: t.tokenAddress, symbol: t.symbol }));
    },

    async encode({ type, asset, amount, enabled }) {
      switch (type) {
        case "supply": return encodeFunctionData({ abi: v3PoolAbi, functionName: "supply", args: [asset, amount, me, 0] });
        case "withdraw": return encodeFunctionData({ abi: v3PoolAbi, functionName: "withdraw", args: [asset, amount, me] });
        case "borrow": return encodeFunctionData({ abi: v3PoolAbi, functionName: "borrow", args: [asset, amount, VARIABLE, 0, me] });
        case "repay": return encodeFunctionData({ abi: v3PoolAbi, functionName: "repay", args: [asset, amount, VARIABLE, me] });
        case "collateral": return encodeFunctionData({ abi: v3PoolAbi, functionName: "setUserUseReserveAsCollateral", args: [asset, enabled] });
      }
    },

    async eventAmount(logs, type, asset) {
      for (const l of logs) {
        if (!isAddressEqual(l.address, pool)) continue;
        let ev;
        try {
          ev = decodeEventLog({ abi: v3PoolAbi, data: l.data, topics: l.topics });
        } catch {
          continue;
        }
        if (ev.eventName !== EVENTS[type] || !isAddressEqual(ev.args.reserve, asset)) continue;
        if (ev.eventName === "Supply" && isAddressEqual(ev.args.onBehalfOf, me)) return ev.args.amount;
        if (ev.eventName === "Withdraw" && isAddressEqual(ev.args.user, me) && isAddressEqual(ev.args.to, me)) return ev.args.amount;
        if (ev.eventName === "Borrow" && isAddressEqual(ev.args.onBehalfOf, me) && BigInt(ev.args.interestRateMode) === VARIABLE) return ev.args.amount;
        if (ev.eventName === "Repay" && isAddressEqual(ev.args.user, me)) return ev.args.amount;
      }
      return undefined;
    },
  };
  return createLendingAdapter(driver, deps);
}
