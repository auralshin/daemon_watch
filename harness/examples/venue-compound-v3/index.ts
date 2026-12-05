// Compound v3 (Comet) USDC market on Ethereum mainnet as a Mandate lending venue. The lending kit runs the policy and
// risk checks from the mandate; this file only reads the market and moves calls. ABI hand-written, checked on a fork.
import { decodeErrorResult, decodeEventLog, encodeFunctionData, erc20Abi, formatUnits, hexToBigInt, isAddressEqual, maxUint256, parseAbi, parseUnits, type Address, type Hex, type Log } from "viem";
import { defineVenue, lendingVenue, requireEvm, type LendingAccount, type LendingAsset, type LendingConnector } from "mandate-harness/sdk";

/** cUSDCv3 on Ethereum mainnet; its base token is USDC. */
export const COMET: Address = "0xc3d688B66703497DAA19211EEdff47f25384cdc3";

export const cometAbi = parseAbi([
  "function baseToken() view returns (address)",
  "function baseTokenPriceFeed() view returns (address)",
  "function decimals() view returns (uint8)",
  "function numAssets() view returns (uint8)",
  "struct AssetInfo { uint8 offset; address asset; address priceFeed; uint64 scale; uint64 borrowCollateralFactor; uint64 liquidateCollateralFactor; uint64 liquidationFactor; uint128 supplyCap; }",
  "function getAssetInfo(uint8 i) view returns (AssetInfo)",
  "function getPrice(address priceFeed) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function borrowBalanceOf(address account) view returns (uint256)",
  "function collateralBalanceOf(address account, address asset) view returns (uint128)",
  // Only the two-argument forms: funds come from and go to the caller, so there is no destination to pin.
  "function supply(address asset, uint256 amount)",
  "function withdraw(address asset, uint256 amount)",
  "event Supply(address indexed from, address indexed dst, uint256 amount)",
  "event Withdraw(address indexed src, address indexed to, uint256 amount)",
  "event SupplyCollateral(address indexed from, address indexed dst, address indexed asset, uint256 amount)",
  "event WithdrawCollateral(address indexed src, address indexed to, address indexed asset, uint256 amount)",
  "error BorrowTooSmall()",
  "error InsufficientReserves()",
  "error InvalidUInt128()",
  "error NotCollateralized()",
  "error Paused()",
  "error SupplyCapExceeded()",
]);
const agentAccountAbi = parseAbi(["function execute(address target, uint256 value, bytes data) returns (bytes)"]);

type Asset = LendingAsset & { address: Address; feed: Address };
type Market = { base: Asset; collateral: Asset[] };
type Call = { to: Address; data: Hex };
type Payload = { calls: Call[]; fn: "supply" | "withdraw"; asset: Asset; base: boolean; amount: bigint; max: boolean };

const comet = { address: COMET, abi: cometAbi } as const;
const MARKET_TTL_MS = 60_000;

export default defineVenue({
  id: "compound-v3",
  kind: "lending",
  label: "Compound v3 (USDC)",
  create(ctx) {
    const { publicClient: pc, sessionWallet: wallet, account: me, executeVia, serial } = requireEvm(ctx);

    async function loadMarket(): Promise<Market> {
      const [base, feed, decimals, n] = await Promise.all([
        pc.readContract({ ...comet, functionName: "baseToken" }),
        pc.readContract({ ...comet, functionName: "baseTokenPriceFeed" }),
        pc.readContract({ ...comet, functionName: "decimals" }),
        pc.readContract({ ...comet, functionName: "numAssets" }),
      ]);
      const infos = await Promise.all(Array.from({ length: n }, (_, i) => pc.readContract({ ...comet, functionName: "getAssetInfo", args: [i] })));
      const [symbol, ...symbols] = await Promise.all([base, ...infos.map((x) => x.asset)].map((t) => pc.readContract({ address: t, abi: erc20Abi, functionName: "symbol" })));
      return {
        base: { symbol, decimals, collateralFactorBps: 0, borrowable: true, address: base, feed },
        collateral: infos.map((x, i) => ({
          symbol: symbols[i],
          decimals: x.scale.toString().length - 1,
          // The liquidation factor, so the kit's health factor reads like Aave's: liquidation below 1.
          collateralFactorBps: Number(x.liquidateCollateralFactor / 10n ** 14n),
          borrowable: false,
          frozen: x.supplyCap === 0n,
          address: x.asset,
          feed: x.priceFeed,
        })),
      };
    }
    let cache: { at: number; market: Promise<Market> } | undefined;
    const market = () => {
      const now = ctx.clock.now();
      if (!cache || now - cache.at > MARKET_TTL_MS)
        cache = { at: now, market: loadMarket().catch((e) => { cache = undefined; throw e; }) };
      return cache.market;
    };

    const priceOf = async (a: Asset) => Number(await pc.readContract({ ...comet, functionName: "getPrice", args: [a.feed] })) / 1e8;
    const units = (raw: bigint, a: Asset) => Number(formatUnits(raw, a.decimals));
    const collateralReads = (m: Market) => m.collateral.map((a) => pc.readContract({ ...comet, functionName: "collateralBalanceOf", args: [me, a.address] }));

    async function valued(m: Market, supplied: bigint, borrowed: bigint, colls: readonly bigint[]): Promise<LendingAccount> {
      const held = m.collateral.flatMap((a, i) => (colls[i] > 0n ? [{ a, raw: colls[i] }] : []));
      const [basePx, ...px] = await Promise.all([m.base, ...held.map((h) => h.a)].map(priceOf));
      return {
        collateral: [{ asset: m.base.symbol, usd: units(supplied, m.base) * basePx, enabled: false }, ...held.map((h, i) => ({ asset: h.a.symbol, usd: units(h.raw, h.a) * px[i] }))],
        debt: [{ asset: m.base.symbol, usd: units(borrowed, m.base) * basePx }],
      };
    }
    const healthFactor = (acct: LendingAccount, m: Market) => {
      const debt = acct.debt.reduce((s, d) => s + d.usd, 0);
      const weighted = acct.collateral.reduce((s, c) => s + (c.usd * (m.collateral.find((a) => a.symbol === c.asset)?.collateralFactorBps ?? 0)) / 10_000, 0);
      return debt > 0 ? weighted / debt : Number.POSITIVE_INFINITY;
    };
    const wrap = (c: Call): Call =>
      executeVia === "agent-account" ? { to: me, data: encodeFunctionData({ abi: agentAccountAbi, functionName: "execute", args: [c.to, 0n, c.data] }) } : c;
    const revertName = (data: Hex | undefined) => {
      try {
        const e = decodeErrorResult({ abi: cometAbi, data: data ?? "0x" });
        return e.args?.length ? `${e.errorName}(${e.args.join(", ")})` : e.errorName;
      } catch {
        return data && data !== "0x" ? `reverted with ${data.slice(0, 10)}` : "reverted without a reason";
      }
    };
    function movedAmount(logs: readonly Log[], p: Payload): bigint | undefined {
      const want = p.base ? (p.fn === "supply" ? "Supply" : "Withdraw") : p.fn === "supply" ? "SupplyCollateral" : "WithdrawCollateral";
      for (const l of logs) {
        if (!isAddressEqual(l.address, COMET)) continue;
        let ev;
        try {
          ev = decodeEventLog({ abi: cometAbi, data: l.data, topics: l.topics });
        } catch {
          continue;
        }
        if (ev.eventName !== want) continue;
        const [who, dest] = "from" in ev.args ? [ev.args.from, ev.args.dst] : [ev.args.src, ev.args.to];
        if (!isAddressEqual(who, me) || !isAddressEqual(dest, me)) continue;
        if ("asset" in ev.args && !isAddressEqual(ev.args.asset, p.asset.address)) continue;
        return ev.args.amount;
      }
      return undefined;
    }

    const connector: LendingConnector<Payload> = {
      assets: async () => {
        const m = await market();
        return [m.base, ...m.collateral];
      },
      async account() {
        const m = await market();
        const [supplied, borrowed, ...colls] = await Promise.all([
          pc.readContract({ ...comet, functionName: "balanceOf", args: [me] }),
          pc.readContract({ ...comet, functionName: "borrowBalanceOf", args: [me] }),
          ...collateralReads(m),
        ]);
        return valued(m, supplied, borrowed, colls);
      },
      async price(symbol) {
        const m = await market();
        const a = [m.base, ...m.collateral].find((x) => x.symbol === symbol);
        if (!a) throw new Error(`${symbol} is not listed on Compound v3 (USDC)`);
        return priceOf(a);
      },

      async build(a) {
        if (a.type === "collateral") throw new Error("Comet has no collateral switch: every supplied collateral asset backs the debt");
        const m = await market();
        const asset = [m.base, ...m.collateral].find((x) => x.symbol === a.asset);
        if (!asset) throw new Error(`${a.asset} is not listed on Compound v3 (USDC)`);
        const base = asset === m.base;
        if (!base && (a.type === "borrow" || a.type === "repay")) throw new Error(`only ${m.base.symbol} can be borrowed or repaid on Compound v3 (USDC)`);
        let max = a.amount === "max";
        let amount = max ? maxUint256 : parseUnits(a.amount, asset.decimals);
        let pull = a.type === "supply" ? amount : 0n;
        if (base && (a.type === "withdraw" || a.type === "repay")) {
          // Comet nets the base asset: a withdraw past the supply would open a borrow, a repay past the debt would supply.
          const [supplied, debt] = await Promise.all([pc.readContract({ ...comet, functionName: "balanceOf", args: [me] }), pc.readContract({ ...comet, functionName: "borrowBalanceOf", args: [me] })]);
          if (a.type === "withdraw" && !max && amount > supplied) throw new Error(`withdraw ${a.amount} ${a.asset} is more than the ${formatUnits(supplied, asset.decimals)} supplied; it would borrow`);
          if (a.type === "repay") {
            if (debt === 0n) throw new Error(`no ${a.asset} debt to repay`);
            if (max || amount >= debt) [max, amount] = [true, maxUint256];
            // uint max repays the debt at mine time: approve 1 bp over today's debt to cover interest until then
            pull = max ? debt + debt / 10_000n + 1n : amount;
          }
        } else if (a.type === "withdraw" && max) {
          [max, amount] = [false, await pc.readContract({ ...comet, functionName: "collateralBalanceOf", args: [me, asset.address] })];
        }
        const calls: Call[] = [];
        if (pull > 0n && (await pc.readContract({ address: asset.address, abi: erc20Abi, functionName: "allowance", args: [me, COMET] })) < pull)
          calls.push({ to: asset.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [COMET, pull] }) });
        const fn = a.type === "supply" || a.type === "repay" ? "supply" : "withdraw";
        calls.push({ to: COMET, data: encodeFunctionData({ abi: cometAbi, functionName: fn, args: [asset.address, amount] }) });
        return { calls: calls.map(wrap), fn, asset, base, amount, max };
      },

      async simulate(p) {
        const from = wallet.account.address;
        if (executeVia === "direct" && !isAddressEqual(from, me)) throw new Error(`direct mode needs the session key to be the account ${me}`);
        const m = await market();
        const reads: Call[] = [
          { to: COMET, data: encodeFunctionData({ abi: cometAbi, functionName: "borrowBalanceOf", args: [me] }) },
          ...m.collateral.map((a) => ({ to: COMET, data: encodeFunctionData({ abi: cometAbi, functionName: "collateralBalanceOf", args: [me, a.address] }) })),
        ];
        const { results } = await pc.simulateCalls({ account: from, calls: [...p.calls, ...reads] });
        const failed = results.findIndex((r) => r.status !== "success");
        if (failed >= 0 && failed < p.calls.length) return { pass: false, detail: `call ${failed + 1} of ${p.calls.length} would revert: ${revertName(results[failed].data)}` };
        if (failed >= 0) throw new Error("post-trade account read failed in simulation");
        const [borrowed, ...colls] = results.slice(p.calls.length).map((r) => hexToBigInt(r.data));
        const after = await valued(m, 0n, borrowed, colls);
        const hf = healthFactor(after, m);
        return { pass: true, detail: `simulated ${p.calls.length} call(s) from ${from}: HF ${Number.isFinite(hf) ? hf.toFixed(4) : "no debt"}`, healthFactorAfter: hf, debtUsdAfter: after.debt[0].usd };
      },

      async submit(p) {
        const hashes = await serial(async () => {
          const out: Hex[] = [];
          for (const [i, c] of p.calls.entries()) {
            const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to: c.to, data: c.data });
            out.push(hash);
            // An approval must land before the action; the action itself is judged in reconcile.
            const { status } = await pc.waitForTransactionReceipt({ hash });
            if (status !== "success" && i < p.calls.length - 1) throw new Error(`approval ${hash} reverted`);
          }
          return out;
        });
        return { ref: hashes.join(","), txHash: hashes[hashes.length - 1] };
      },

      async reconcile(s, p) {
        if (!s.txHash) return { pass: false, detail: "no transaction hash" };
        const rc = await pc.waitForTransactionReceipt({ hash: s.txHash as Hex });
        if (rc.status !== "success") return { pass: false, detail: `transaction ${s.txHash} reverted on-chain` };
        const got = movedAmount(rc.logs, p);
        if (got === undefined) return { pass: false, detail: `no Comet ${p.fn} event for ${me} in ${s.txHash}` };
        const shown = formatUnits(got, p.asset.decimals);
        if (p.max ? got === 0n : got !== p.amount) return { pass: false, detail: `Comet moved ${shown} ${p.asset.symbol}, the built amount was ${formatUnits(p.amount, p.asset.decimals)}` };
        return { pass: true, detail: `${p.fn} ${shown} ${p.asset.symbol} confirmed on Compound v3`, fill: { asset: p.asset.symbol, amount: shown } };
      },
    };

    return { ...lendingVenue(ctx, connector), types: ["supply", "withdraw", "borrow", "repay"] };
  },
});
