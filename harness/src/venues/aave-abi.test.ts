import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MethodNotFoundRpcError, decodeFunctionData, getAddress, type Address, type PublicClient, type WalletClient } from "viem";
import { loadMandate } from "../core/mandate.ts";
import { createPipeline } from "../core/pipeline.ts";
import type { ActorContext, Built, LendingAction, Portfolio } from "../core/types.ts";
import { ApprovalStore } from "../security/approvals.ts";
import { maxUint256 } from "viem";
import { createLendingAdapter, erc20Abi, hfNumber, toRaw, v3PoolAbi, v4SpokeAbi, withinTolerance, type AccountTotals, type LendingDeps, type LendingDriver, type ReserveView } from "./aave-abi.ts";
import { createAaveV3Adapter } from "./aave-v3.ts";
import { createAaveV4Adapter } from "./aave-v4.ts";

const { mandate, hash } = loadMandate(new URL("../../mandate.json", import.meta.url));
const ctx: ActorContext = { actor: "unit", env: "live", clock: { now: () => Date.parse("2026-12-05T00:00:00Z") }, mandate, mandateHash: hash };
const me: Address = "0x00000000000000000000000000000000000000a1";
const deps = (publicClient: Partial<PublicClient> = {}): LendingDeps => ({
  publicClient: publicClient as PublicClient,
  sessionWallet: { account: { address: me } } as unknown as WalletClient,
  account: me,
  deployment: { aaveV3Pool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2", aaveV4Spoke: "0x94e7A5dCbE816e498b89aB752661904E2F56c485" },
  executeVia: "direct",
});

describe("amount and HF helpers", () => {
  it("parses whole-unit strings exactly and refuses more decimals than the token has", () => {
    assert.equal(toRaw("1500", 6), 1_500_000_000n);
    assert.equal(toRaw("0.000001", 6), 1n);
    assert.equal(toRaw("0.0000001", 6), undefined);
    assert.equal(toRaw("1.123456789012345678", 18), 1_123456789012345678n);
  });
  it("maps the protocols' uint-max HF to Infinity and compares without NaN", () => {
    assert.equal(hfNumber(2n ** 256n - 1n), Number.POSITIVE_INFINITY);
    assert.equal(hfNumber(1_600_000_000_000_000_000n), 1.6);
    assert.ok(withinTolerance(Infinity, Infinity, 1e-3));
    assert.ok(!withinTolerance(Infinity, 3.2, 1e-3));
    assert.ok(withinTolerance(1.6, 1.6015, 1e-3));
    assert.ok(!withinTolerance(1.6, 1.603, 1e-3));
  });
});

for (const [name, create] of [["aave-v3", createAaveV3Adapter], ["aave-v4", createAaveV4Adapter]] as const) {
  describe(`${name} policy (no chain reads)`, () => {
    const adapter = create(deps());
    const act = (x: Partial<LendingAction>) => ({ venue: name, type: "supply", asset: "WETH", amount: "1", ...x }) as LendingAction;
    const policy = (x: Partial<LendingAction>) => adapter.policy(act(x), ctx);

    it("pins onBehalfOf to the account, case-insensitively", async () => {
      assert.equal((await policy({ onBehalfOf: me.toUpperCase().replace("0X", "0x") })).pass, true);
      const r = await policy({ type: "borrow", asset: "USDC", onBehalfOf: "0x000000000000000000000000000000000000dEaD" });
      assert.equal(r.pass, false);
      assert.match(r.detail, /not the agent account/);
    });
    it('accepts "max" only for withdraw and repay', async () => {
      assert.equal((await policy({ amount: "max" })).pass, false);
      assert.equal((await policy({ type: "borrow", asset: "USDC", amount: "max" })).pass, false);
      assert.equal((await policy({ type: "withdraw", amount: "max" })).pass, true);
      assert.equal((await policy({ type: "repay", asset: "USDC", amount: "max" })).pass, true);
    });
    it("keeps supply and borrow lists apart and refuses zero amounts", async () => {
      assert.match((await policy({ type: "borrow", asset: "WETH" })).detail, /not allowed for borrow/);
      assert.match((await policy({ asset: "WBTC" })).detail, /not allowed for supply/);
      assert.match((await policy({ amount: "0.000" })).detail, /above zero/);
    });
    it("needs enabled for a collateral toggle, and ignores its amount", async () => {
      assert.equal((await policy({ type: "collateral", amount: "0" })).pass, false);
      assert.equal((await policy({ type: "collateral", amount: "0", enabled: true })).pass, true);
    });
    it("treats repay as risk-reducing, supply never, withdraw only when a read shows no debt", async () => {
      assert.equal(adapter.riskReducing(act({})), false);
      assert.equal(adapter.riskReducing(act({ type: "repay", asset: "USDC" })), true);
      assert.equal(await adapter.riskReducing(act({ type: "withdraw" })), false, "no chain to read");
      assert.equal(adapter.riskReducing(act({ type: "borrow", asset: "USDC" })), false);
    });
  });
}

describe("simulate without eth_simulateV1", () => {
  const built = (calls: number): Built => ({
    venue: "aave-v3",
    action: { venue: "aave-v3", type: "withdraw", asset: "WETH", amount: "1" },
    usdNotional: 0,
    summary: "",
    payload: { calls: Array.from({ length: calls }, () => ({ to: me, data: "0x" })), asset: me, decimals: 18, amount: 1n, max: false },
  });
  const client = {
    simulateCalls: async () => {
      throw new MethodNotFoundRpcError(new Error("the method eth_simulateV1 does not exist"));
    },
    call: async () => ({ data: "0x" as const }),
  } as unknown as Partial<PublicClient>;

  it("falls back to eth_call for a single call and says HF was only projected", async () => {
    const r = await createAaveV3Adapter(deps(client)).simulate(built(1), ctx);
    assert.equal(r.pass, true);
    assert.match(r.detail, /eth_call only/);
  });
  it("fails closed when an approval must land first", async () => {
    const r = await createAaveV3Adapter(deps(client)).simulate(built(2), ctx);
    assert.equal(r.pass, false);
  });
});

describe("gate 4 rules (fake driver, no chain)", () => {
  const weth = (over: Partial<ReserveView> = {}): ReserveView => ({
    decimals: 18, priceUsd: 2000, factorBps: 8000, active: true, paused: false, frozen: false, borrowable: true, collateralAllowed: true,
    supplyRoom: null, borrowRoom: null, liquidity: 10n ** 30n, supplied: 10n * 10n ** 18n, debt: 0n, collateral: true, ...over,
  });
  const usdc = (over: Partial<ReserveView> = {}): ReserveView => weth({ decimals: 6, priceUsd: 1, factorBps: 0, collateralAllowed: false, supplied: 0n, collateral: false, ...over });
  const totals = (weightedUsd: number, debtUsd: number, blocker?: string): AccountTotals => ({
    collateralUsd: weightedUsd / 0.8, debtUsd, weightedUsd, borrowCapacityUsd: 1e9, blocker,
    hfWad: debtUsd > 0 ? BigInt(Math.floor((weightedUsd / debtUsd) * 1e18)) : maxUint256,
  });
  const fakeDriver = (view: ReserveView, acct: AccountTotals): LendingDriver => ({
    id: "aave-v3", label: "fake", target: me, pins: "", accountCall: "0x",
    decodeAccount: () => acct, readAccount: async () => acct, reserve: async () => view, encode: async () => "0x", eventAmount: async () => undefined,
    find: async () => me, held: async () => [],
  });
  const fake = (view: ReserveView, acct: AccountTotals) => createLendingAdapter(fakeDriver(view, acct), deps());
  const risk = (view: ReserveView, acct: AccountTotals, x: Partial<LendingAction>) =>
    fake(view, acct).risk({ venue: "aave-v3", type: "supply", asset: "WETH", amount: "1", ...x } as LendingAction, ctx);

  const cases: { name: string; view: ReserveView; acct: AccountTotals; action: Partial<LendingAction>; detail?: RegExp; nearest?: string }[] = [
    { name: "max_trade_usd caps a supply", view: weth(), acct: totals(0, 0), action: { amount: "6" }, detail: /max_trade_usd/, nearest: "5" },
    { name: "max_borrow_usd caps total debt", view: usdc(), acct: totals(100_000, 19_000), action: { type: "borrow", asset: "USDC", amount: "2000" }, detail: /max_borrow_usd/, nearest: "1000" },
    { name: "supply cap headroom", view: weth({ supplyRoom: 2n * 10n ** 18n }), acct: totals(0, 0), action: { amount: "3" }, detail: /supply cap/, nearest: "2" },
    { name: "borrow cap headroom", view: usdc({ borrowRoom: 500_000_000n }), acct: totals(100_000, 0), action: { type: "borrow", asset: "USDC", amount: "1000" }, detail: /borrow cap/, nearest: "500" },
    { name: "withdraw keeps HF at the floor", view: weth(), acct: totals(16_000, 5000), action: { type: "withdraw", amount: "6" }, detail: /HF floor/, nearest: "4.9995" },
    { name: "a paused reserve stops a supply", view: weth({ paused: true }), acct: totals(0, 0), action: {}, detail: /paused/ },
    { name: "a paused reserve stops a withdraw", view: weth({ paused: true }), acct: totals(0, 0), action: { type: "withdraw" }, detail: /paused/ },
    { name: "a frozen reserve stops a supply", view: weth({ frozen: true }), acct: totals(0, 0), action: {}, detail: /frozen/ },
    { name: "a frozen reserve still allows a withdraw", view: weth({ frozen: true }), acct: totals(0, 0), action: { type: "withdraw" } },
    { name: "collateral off below the floor is refused", view: weth(), acct: totals(16_000, 5000), action: { type: "collateral", enabled: false }, detail: /below the floor/ },
    { name: "collateral off with no debt is fine", view: weth(), acct: totals(16_000, 0), action: { type: "collateral", enabled: false } },
    { name: "a borrow with nothing enabled as collateral says so", view: usdc(), acct: totals(0, 0), action: { type: "borrow", asset: "USDC", amount: "10" }, detail: /no collateral is enabled/ },
    { name: "an eMode account cannot borrow", view: usdc(), acct: totals(100_000, 0, "account is in eMode 1"), action: { type: "borrow", asset: "USDC", amount: "10" }, detail: /eMode/ },
    { name: "an eMode account can still supply", view: weth(), acct: totals(100_000, 0, "account is in eMode 1"), action: {} },
    { name: "more decimals than the token has", view: usdc(), acct: totals(0, 0), action: { asset: "USDC", amount: "0.0000001" }, detail: /decimals/ },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const r = await risk(c.view, c.acct, c.action);
      assert.equal(r.pass, !c.detail, r.detail);
      if (c.detail) assert.match(r.detail, c.detail);
      if (c.nearest) {
        assert.equal(r.pass ? undefined : r.nearest, c.nearest);
        assert.equal((await risk(c.view, c.acct, { ...c.action, amount: c.nearest })).pass, true, "the nearest amount passes");
      }
    });
  }

  it("classes a withdraw as risk-reducing from a fresh read, so a borrow filled since is seen", async () => {
    let acct = totals(16_000, 0);
    const withdraw = { venue: "aave-v3", type: "withdraw", asset: "WETH", amount: "1" } as LendingAction;
    const live = createLendingAdapter({ ...fakeDriver(weth(), acct), readAccount: async () => acct }, deps());
    assert.equal(await live.riskReducing(withdraw), true, "cold start, no debt");
    await live.risk({ venue: "aave-v3", type: "supply", asset: "WETH", amount: "1" }, ctx);
    acct = totals(16_000, 5000);
    assert.equal(await live.riskReducing(withdraw), false, "debt appeared after the last read");
    assert.equal(await createLendingAdapter({ ...fakeDriver(weth(), acct), readAccount: async () => { throw new Error("rpc down"); } }, deps()).riskReducing(withdraw), false, "a failed read is not reducing");
  });

  it("fails closed without an oracle price", async () => {
    await assert.rejects(risk(weth({ priceUsd: 0 }), totals(0, 0), {}), /no oracle price/);
  });

  it("sends a supply through the take rate class, human approval, the breaker and mandate expiry", async () => {
    const pipe = (breaker: Portfolio["risk"]["breaker"] = "ok") =>
      createPipeline({
        adapters: { "aave-v3": fake(weth(), totals(0, 0)) },
        approvals: new ApprovalStore(ctx.clock.now),
        portfolio: async () => ({ asOf: 0, navUsd: 0, grossExposureUsd: 0, venues: [], exposure: [], risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 3, breaker } }),
        dryRun: false,
      });
    const supply = { venue: "aave-v3", type: "supply", asset: "WETH", amount: "3" }; // $6,000, above auto_approve_below_usd
    const held = await pipe().execute(supply, ctx);
    assert.equal(held.status, "needs-approval", held.reason);
    assert.match(held.gates[1].detail, /\/20 take actions/);
    const tripped = await pipe("tripped").execute(supply, ctx);
    assert.equal(tripped.gates.at(-1)?.n, 4);
    assert.match(tripped.reason ?? "", /breaker/);
    const expired = await pipe().execute(supply, { ...ctx, clock: { now: () => Date.parse(mandate.expires) + 1 } });
    assert.equal(expired.gates.at(-1)?.n, 3);
    assert.match(expired.reason ?? "", /expired/);
  });
});

describe("reserve discovery from the mandate and the chain (fake chain, no code per asset)", () => {
  const DAI: Address = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  const ODD: Address = "0x00000000000000000000000000000000000000dd";
  const withDai = { ...mandate, venues: { ...mandate.venues, "aave-v3": { ...mandate.venues["aave-v3"]!, supply: ["WETH", "USDC", "DAI", "XYZ"] }, "aave-v4": { ...mandate.venues["aave-v4"]!, supply: ["WETH", "USDC", "DAI", "XYZ"] } } };
  const daiCtx: ActorContext = { ...ctx, mandate: withDai };
  const symbolOf: Record<string, string> = { [WETH.toLowerCase()]: "WETH", [DAI.toLowerCase()]: "DAI", [ODD.toLowerCase()]: "<b>ODD</b>" };
  const supplied = new Set<string>();
  const [F, Z] = ["f".repeat(64), "0".repeat(64)];

  // Answers by function name, the way both drivers read: provider, oracle, data provider, spoke, hub, tokens.
  const client = (tokens: { symbol: string; tokenAddress: Address }[]) =>
    ({
      readContract: async ({ functionName, args = [], address }: { functionName: string; args?: readonly unknown[]; address: Address }) => {
        const asset = String(args[0] ?? "").toLowerCase();
        const r = {
          ADDRESSES_PROVIDER: me, getPriceOracle: me, getPoolDataProvider: me, ORACLE: me,
          getAllReservesTokens: tokens,
          getReserveConfigurationData: [18n, 7500n, 8000n, 0n, 0n, true, true, false, true, false],
          getPaused: false, getReserveCaps: [0n, 0n], getATokenTotalSupply: 0n, getTotalDebt: 0n, getVirtualUnderlyingBalance: 10n ** 30n,
          getAssetPrice: 100_000_000n, getReservePrice: 100_000_000n,
          getUserReserveData: [supplied.has(asset) ? 3n * 10n ** 18n : 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0, supplied.has(asset)],
          allowance: 0n,
          symbol: symbolOf[address.toLowerCase()],
          getReserveCount: BigInt(tokens.length),
          getReserve: { underlying: tokens[Number(args[0])]?.tokenAddress, hub: me, assetId: Number(args[0]), decimals: 18, collateralRisk: 0, flags: 0x04, dynamicConfigKey: 0 },
          getDynamicReserveConfig: { collateralFactor: 8000, maxLiquidationBonus: 0, liquidationFee: 0 },
          getSpokeConfig: { addCap: 10n ** 9n, drawCap: 10n ** 9n, riskPremiumThreshold: 0, active: true, halted: false },
          getSpokeAddedAssets: 0n, getSpokeTotalOwed: 0n, getAssetLiquidity: 10n ** 30n,
          getUserSuppliedAssets: supplied.has(String(tokens[Number(args[0])]?.tokenAddress).toLowerCase()) ? 3n * 10n ** 18n : 0n,
          getUserTotalDebt: 0n, getUserReserveStatus: [true, false], getUserEMode: 0n,
        }[functionName];
        if (r === undefined) throw new Error(`unexpected read ${functionName}`);
        return r;
      },
      // No debt in either layout: v3 debt is word 1, v4 debt is word 4; both HFs read as uint max.
      call: async () => ({ data: `0x${[F, Z, F, F, Z, F, F].join("")}` }),
    }) as unknown as Partial<PublicClient>;
  const listed = [{ symbol: "WETH", tokenAddress: WETH }, { symbol: "DAI", tokenAddress: DAI }, { symbol: "<b>ODD</b>", tokenAddress: ODD }];
  const supply = (asset: string) => ({ venue: "aave-v3", type: "supply", asset, amount: "2.5" }) as LendingAction;

  it("aave-v3 supplies an asset added only to the mandate, at the address and decimals the protocol lists", async () => {
    const b = await createAaveV3Adapter(deps(client(listed))).build(supply("DAI"), daiCtx);
    const call = decodeFunctionData({ abi: v3PoolAbi, data: (b.payload as { calls: { data: `0x${string}` }[] }).calls[1].data });
    assert.deepEqual(call.args, [DAI, 2_500_000_000_000_000_000n, getAddress(me), 0]);
    const approve = decodeFunctionData({ abi: erc20Abi, data: (b.payload as { calls: { to: Address; data: `0x${string}` }[] }).calls[0].data });
    assert.deepEqual(approve.args, ["0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2", 2_500_000_000_000_000_000n]);
  });
  it("aave-v4 maps a mandate symbol to the one spoke reserve whose token reports it", async () => {
    const b = await createAaveV4Adapter(deps(client(listed))).build({ ...supply("DAI"), venue: "aave-v4" }, daiCtx);
    const call = decodeFunctionData({ abi: v4SpokeAbi, data: (b.payload as { calls: { data: `0x${string}` }[] }).calls[1].data });
    assert.deepEqual(call.args, [1n, 2_500_000_000_000_000_000n, getAddress(me)]);
  });
  it("aave-v4 never matches a reserve whose symbol() cannot be read, and still snapshots it by address", async () => {
    const BYTES32: Address = "0x00000000000000000000000000000000000000ee"; // no symbolOf entry: its symbol() read throws, like MKR's bytes32
    const odd = [...listed, { symbol: "MKR", tokenAddress: BYTES32 }];
    const v4 = createAaveV4Adapter(deps(client(odd)));
    const b = await v4.build({ ...supply("DAI"), venue: "aave-v4" }, daiCtx);
    assert.deepEqual(decodeFunctionData({ abi: v4SpokeAbi, data: (b.payload as { calls: { data: `0x${string}` }[] }).calls[1].data }).args, [1n, 2_500_000_000_000_000_000n, getAddress(me)]);
    supplied.add(BYTES32.toLowerCase());
    const snap = await v4.snapshot();
    supplied.clear();
    assert.equal(snap.error, undefined);
    assert.deepEqual(snap.positions.map((p) => [p.label, p.usd]), [[`${BYTES32} supplied`, 3]]);
  });
  it("aave-v4 reads a failed symbol() again on the next call instead of keeping the gap", async () => {
    const v4 = createAaveV4Adapter(deps(client(listed)));
    delete symbolOf[DAI.toLowerCase()];
    const first = await v4.build({ ...supply("DAI"), venue: "aave-v4" }, daiCtx).catch((e: Error) => e);
    symbolOf[DAI.toLowerCase()] = "DAI";
    assert.match(String(first), /DAI matches 0 reserves/);
    assert.ok(await v4.build({ ...supply("DAI"), venue: "aave-v4" }, daiCtx));
  });
  for (const [name, create] of [["aave-v3", createAaveV3Adapter], ["aave-v4", createAaveV4Adapter]] as const) {
    it(`${name} refuses a symbol the protocol lists twice or not at all`, async () => {
      const twice = [...listed, { symbol: "DAI", tokenAddress: ODD }];
      symbolOf[ODD.toLowerCase()] = "DAI";
      await assert.rejects(create(deps(client(twice))).build({ ...supply("DAI"), venue: name }, daiCtx), /DAI matches 2 reserves/);
      symbolOf[ODD.toLowerCase()] = "<b>ODD</b>";
      await assert.rejects(create(deps(client(listed))).build({ ...supply("XYZ"), venue: name }, daiCtx), /XYZ matches 0 reserves/);
    });
    it(`${name} snapshots every reserve the account holds, labelling odd symbols by address`, async () => {
      supplied.clear();
      supplied.add(DAI.toLowerCase());
      supplied.add(ODD.toLowerCase());
      const snap = await create(deps(client(listed))).snapshot();
      supplied.clear();
      assert.equal(snap.error, undefined);
      assert.deepEqual(snap.positions.map((p) => [p.label, p.asset, p.usd]), [["DAI supplied", "DAI", 3], [`${ODD} supplied`, ODD, 3]]);
    });
  }
});
