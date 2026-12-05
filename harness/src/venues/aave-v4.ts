// Aave v4 Main Spoke. No `to` and no rate mode: funds always go to msg.sender, which must be onBehalfOf.
// Supply never enables collateral, and borrows are allowed down to HF 1.00, so the mandate floor is the only buffer.
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, isAddressEqual, type Address, type Hex } from "viem";
import type { LendingAction, VenueAdapter } from "../core/types.ts";
import {
  capRoom,
  createLendingAdapter,
  erc20Abi,
  v4HubAbi,
  v4OracleAbi,
  v4SpokeAbi,
  weightedUsd,
  type AccountTotals,
  type LendingDeps,
  type LendingDriver,
} from "./aave-abi.ts";

type ReserveRef = { id: bigint; hub: Address; assetId: bigint; decimals: number };
const EVENTS = { supply: "Supply", withdraw: "Withdraw", borrow: "Borrow", repay: "Repay" } as const;

export function createAaveV4Adapter(deps: LendingDeps): VenueAdapter<LendingAction> {
  const pc = deps.publicClient;
  const spoke = deps.deployment.aaveV4Spoke;
  const me = deps.account;

  // Reserve ids are spoke-local and one underlying may be listed twice, so resolve by scanning and refuse ambiguity.
  let scan: Promise<{ underlying: Address; symbol: string; ref: ReserveRef }[]> | undefined;
  const reserves = () =>
    (scan ??= (async () => {
      const count = await pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getReserveCount" });
      const ids = Array.from({ length: Number(count) }, (_, i) => BigInt(i));
      const rs = await Promise.all(ids.map((id) => pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getReserve", args: [id] })));
      // An unreadable symbol (reverts, or bytes32 like MKR) reads as "": never a mandate symbol, still held and shown by address.
      const symbols = await Promise.all(rs.map((r) => pc.readContract({ address: r.underlying, abi: erc20Abi, functionName: "symbol" }).catch(() => "")));
      if (symbols.includes("")) scan = undefined; // the failure may be the RPC, so read again next time
      return rs.map((r, i) => ({ underlying: r.underlying, symbol: symbols[i], ref: { id: ids[i], hub: r.hub, assetId: BigInt(r.assetId), decimals: r.decimals } }));
    })().catch((e) => {
      scan = undefined;
      throw e;
    }));
  const resolve = async (asset: Address): Promise<ReserveRef> => {
    const hits = (await reserves()).filter((r) => isAddressEqual(r.underlying, asset));
    if (hits.length !== 1) throw new Error(`${asset} matches ${hits.length} reserves on the v4 spoke; refusing to guess`);
    return hits[0].ref;
  };
  let oracleP: Promise<Address> | undefined;
  const oracle = () =>
    (oracleP ??= pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "ORACLE" }).catch((e) => {
      oracleP = undefined;
      throw e;
    }));

  const decodeAccount = (data: Hex): AccountTotals => {
    const s = decodeFunctionResult({ abi: v4SpokeAbi, functionName: "getUserAccountData", data });
    const collateralUsd = Number(s.totalCollateralValue) / 1e26;
    const debtUsd = Number(s.totalDebtValueRay) / 1e53;
    const weighted = weightedUsd(s.healthFactor, debtUsd, (collateralUsd * Number(s.avgCollateralFactor)) / 1e18);
    return { collateralUsd, debtUsd, weightedUsd: weighted, borrowCapacityUsd: weighted - debtUsd, hfWad: s.healthFactor };
  };
  const accountCall = encodeFunctionData({ abi: v4SpokeAbi, functionName: "getUserAccountData", args: [me] });

  const driver: LendingDriver = {
    id: "aave-v4",
    label: "Aave v4 Main Spoke",
    target: spoke,
    pins: " (msg.sender is onBehalfOf; no multicall, position managers or permits)",
    accountCall,
    decodeAccount,

    async readAccount() {
      const res = await pc.call({ to: spoke, data: accountCall });
      if (!res.data) throw new Error("getUserAccountData returned no data");
      return decodeAccount(res.data);
    },

    async reserve(asset) {
      const ref = await resolve(asset);
      const [res, price, hubCfg, added, owed, liquidity, supplied, debt, status] = await Promise.all([
        pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getReserve", args: [ref.id] }),
        oracle().then((o) => pc.readContract({ address: o, abi: v4OracleAbi, functionName: "getReservePrice", args: [ref.id] })),
        pc.readContract({ address: ref.hub, abi: v4HubAbi, functionName: "getSpokeConfig", args: [ref.assetId, spoke] }),
        pc.readContract({ address: ref.hub, abi: v4HubAbi, functionName: "getSpokeAddedAssets", args: [ref.assetId, spoke] }),
        pc.readContract({ address: ref.hub, abi: v4HubAbi, functionName: "getSpokeTotalOwed", args: [ref.assetId, spoke] }),
        pc.readContract({ address: ref.hub, abi: v4HubAbi, functionName: "getAssetLiquidity", args: [ref.assetId] }),
        pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getUserSuppliedAssets", args: [ref.id, me] }),
        pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getUserTotalDebt", args: [ref.id, me] }),
        pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getUserReserveStatus", args: [ref.id, me] }),
      ]);
      // Borrow, withdraw and collateral-off rebind collateral to the latest dynamic key, so project with it.
      const dyn = await pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getDynamicReserveConfig", args: [ref.id, res.dynamicConfigKey] });
      return {
        decimals: ref.decimals,
        priceUsd: Number(price) / 1e8,
        factorBps: dyn.collateralFactor,
        active: hubCfg.active,
        paused: (res.flags & 0x01) !== 0 || hubCfg.halted,
        frozen: (res.flags & 0x02) !== 0,
        borrowable: (res.flags & 0x04) !== 0,
        collateralAllowed: dyn.collateralFactor > 0,
        supplyRoom: capRoom(BigInt(hubCfg.addCap), ref.decimals, added),
        borrowRoom: capRoom(BigInt(hubCfg.drawCap), ref.decimals, owed),
        liquidity,
        supplied,
        debt,
        collateral: status[0],
      };
    },

    async find(symbol) {
      const hits = (await reserves()).filter((r) => r.symbol === symbol);
      const tokens = new Set(hits.map((r) => r.underlying.toLowerCase()));
      if (tokens.size !== 1) throw new Error(`${symbol} matches ${tokens.size} reserves on the v4 spoke; refusing to guess`);
      return hits[0].underlying;
    },

    async held() {
      const all = await reserves();
      const rows = await Promise.all(
        all.map((r) =>
          Promise.all([
            pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getUserSuppliedAssets", args: [r.ref.id, me] }),
            pc.readContract({ address: spoke, abi: v4SpokeAbi, functionName: "getUserTotalDebt", args: [r.ref.id, me] }),
          ]),
        ),
      );
      return all.filter((_, i) => rows[i][0] > 0n || rows[i][1] > 0n).map((r) => ({ asset: r.underlying, symbol: r.symbol }));
    },

    async encode({ type, asset, amount, enabled }) {
      const { id } = await resolve(asset);
      switch (type) {
        case "supply": return encodeFunctionData({ abi: v4SpokeAbi, functionName: "supply", args: [id, amount, me] });
        case "withdraw": return encodeFunctionData({ abi: v4SpokeAbi, functionName: "withdraw", args: [id, amount, me] });
        case "borrow": return encodeFunctionData({ abi: v4SpokeAbi, functionName: "borrow", args: [id, amount, me] });
        case "repay": return encodeFunctionData({ abi: v4SpokeAbi, functionName: "repay", args: [id, amount, me] });
        case "collateral": return encodeFunctionData({ abi: v4SpokeAbi, functionName: "setUsingAsCollateral", args: [id, enabled, me] });
      }
    },

    async eventAmount(logs, type, asset) {
      const { id } = await resolve(asset);
      for (const l of logs) {
        if (!isAddressEqual(l.address, spoke)) continue;
        let ev;
        try {
          ev = decodeEventLog({ abi: v4SpokeAbi, data: l.data, topics: l.topics });
        } catch {
          continue;
        }
        if (ev.eventName !== EVENTS[type] || ev.args.reserveId !== id || !isAddressEqual(ev.args.user, me)) continue;
        if (ev.eventName === "Supply" || ev.eventName === "Withdraw") return ev.args.suppliedAmount;
        if (ev.eventName === "Borrow") return ev.args.drawnAmount;
        if (ev.eventName === "Repay") return ev.args.totalAmountRepaid;
      }
      return undefined;
    },
  };
  return createLendingAdapter(driver, deps);
}
