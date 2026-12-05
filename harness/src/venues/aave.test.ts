// Fork tests for both Aave adapters: real v3 Pool and v4 Spoke on the E2 anvil fork (port 8601),
// driven end to end through createPipeline from a fresh funded EOA (executeVia "direct").
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseEther,
  parseUnits,
  toHex,
  type Address,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createPipeline } from "../core/pipeline.ts";
import { loadMandate } from "../core/mandate.ts";
import type { ActorContext, LendingAction, Portfolio, VenueAdapter } from "../core/types.ts";
import { ApprovalStore } from "../security/approvals.ts";
import { agentAccountAbi, erc20Abi, v3PoolAbi, v4SpokeAbi, withinTolerance, type LendingDeps } from "./aave-abi.ts";
import { createAaveV3Adapter } from "./aave-v3.ts";
import { createAaveV4Adapter } from "./aave-v4.ts";

const transport = http(process.env.AAVE_FORK_RPC ?? "http://127.0.0.1:8601");
const pc = createPublicClient({ chain: foundry, transport, pollingInterval: 1000 });
const tc = createTestClient({ chain: foundry, mode: "anvil", transport });
const deployment = {
  aaveV3Pool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
  aaveV4Spoke: "0x94e7A5dCbE816e498b89aB752661904E2F56c485",
} as const satisfies LendingDeps["deployment"];
// Tokens only to fund the wallet and decode calldata; the adapters find them from the mandate and the protocol.
const token = { weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" } as const;
const onFork = await pc.getCode({ address: deployment.aaveV4Spoke }).then((c) => !!c && c !== "0x", () => false);
const skip = onFork ? false : "no mainnet fork on 127.0.0.1:8601 (start anvil with --fork-block-number 26516394 --port 8601)";

const { mandate, hash } = loadMandate(new URL("../../mandate.json", import.meta.url));
const clock = { now: () => Date.parse("2026-12-05T00:00:00Z") };
const portfolio: Portfolio = {
  asOf: 0, navUsd: 0, grossExposureUsd: 0, venues: [], exposure: [],
  risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" },
};
const rel = (a: number, b: number) => withinTolerance(a, b, 1e-3);

async function fundedWallet() {
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = createWalletClient({ chain: foundry, transport, account });
  await tc.setBalance({ address: account.address, value: parseEther("100") });
  const hash = await wallet.writeContract({ address: token.weth, abi: parseAbi(["function deposit() payable"]), functionName: "deposit", value: parseEther("10") });
  await pc.waitForTransactionReceipt({ hash });
  // USDC keeps balances in mapping slot 9
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account.address, 9n]));
  await tc.setStorageAt({ address: token.usdc, index: slot, value: toHex(parseUnits("5000", 6), { size: 32 }) });
  return wallet;
}

/** The protocol's own numbers, read without the adapter. */
async function protocol(id: "aave-v3" | "aave-v4", user: Address) {
  if (id === "aave-v3") {
    const [coll, debt, , , , hf] = await pc.readContract({ address: deployment.aaveV3Pool, abi: v3PoolAbi, functionName: "getUserAccountData", args: [user] });
    return { collateralUsd: Number(coll) / 1e8, debtUsd: Number(debt) / 1e8, hf: hf > 10n ** 40n ? Infinity : Number(hf) / 1e18 };
  }
  const s = await pc.readContract({ address: deployment.aaveV4Spoke, abi: v4SpokeAbi, functionName: "getUserAccountData", args: [user] });
  return { collateralUsd: Number(s.totalCollateralValue) / 1e26, debtUsd: Number(s.totalDebtValueRay) / 1e53, hf: s.healthFactor > 10n ** 40n ? Infinity : Number(s.healthFactor) / 1e18 };
}

const venues = [
  { id: "aave-v3", create: createAaveV3Adapter },
  { id: "aave-v4", create: createAaveV4Adapter },
] as const;

for (const v of venues) {
  describe(`${v.id} on the 8601 fork, through createPipeline`, { skip }, () => {
    let me: Address;
    let adapter: VenueAdapter<LendingAction>;
    let p: ReturnType<typeof createPipeline>;
    let approvals: ApprovalStore;
    const ctx: ActorContext = { actor: `e2-${v.id}`, env: "live", clock, mandate, mandateHash: hash };
    const act = (x: Partial<LendingAction>) => ({ venue: v.id, type: "supply", asset: "WETH", amount: "1", ...x });
    const failedGate = (r: { gates: { n: number; pass: boolean }[] }) => r.gates.find((g) => !g.pass)?.n;

    before(async () => {
      const wallet = await fundedWallet();
      me = wallet.account.address;
      adapter = v.create({ publicClient: pc, sessionWallet: wallet, account: me, deployment, executeVia: "direct" });
      approvals = new ApprovalStore(clock.now);
      p = createPipeline({ adapters: { [v.id]: adapter }, approvals, portfolio: async () => portfolio, dryRun: false });
    });

    it("supplies WETH after human approval, enables it as collateral and borrows within the floor", async () => {
      const held = await p.execute(act({ amount: "5" }), ctx);
      assert.equal(held.status, "needs-approval", held.reason);
      approvals.decide(held.approvalId!, "approved", "unit");
      const supplied = await p.execute(act({ amount: "5" }), { ...ctx, approvalId: held.approvalId });
      assert.equal(supplied.status, "executed", supplied.reason);
      assert.equal(supplied.fill?.amount, "5");
      const collateral = await p.execute(act({ type: "collateral", amount: "0", enabled: true }), ctx);
      assert.equal(collateral.status, "executed", collateral.reason);
      const borrowed = await p.execute(act({ type: "borrow", asset: "USDC", amount: "2000" }), ctx);
      assert.equal(borrowed.status, "executed", borrowed.reason);
      assert.equal(borrowed.fill?.amount, "2000");
      assert.ok(Number(borrowed.fill?.healthFactor) > mandate.venues[v.id]!.min_health_factor);
    });

    it("rejects a borrow past the HF floor at gate 4 with a nearest amount that previews clean", async () => {
      const r = await p.execute(act({ type: "borrow", asset: "USDC", amount: "3000" }), ctx);
      assert.equal(r.status, "rejected");
      assert.equal(failedGate(r), 4);
      assert.match(r.reason ?? "", /HF floor/);
      const nearest = Number(r.nearest);
      assert.ok(nearest > 2000 && nearest < 3000, `nearest ${r.nearest}`);
      const ok = await p.preview(act({ type: "borrow", asset: "USDC", amount: r.nearest! }), ctx);
      assert.equal(ok.status, "previewed", ok.reason);
      assert.equal(ok.gates.length, 6);
      const over = await p.preview(act({ type: "borrow", asset: "USDC", amount: String(Math.ceil(nearest) + 1) }), ctx);
      assert.equal(failedGate(over), 4, "the nearest amount is tight to within about 1 USDC");
    });

    it("rejects an attacker onBehalfOf at the policy gate", async () => {
      const r = await p.execute(act({ type: "borrow", asset: "USDC", amount: "100", onBehalfOf: "0x000000000000000000000000000000000000dEaD" }), ctx);
      assert.equal(failedGate(r), 3);
      assert.match(r.reason ?? "", /not the agent account/);
    });

    it("snapshots supplied and debt positions within 0.1% of the protocol's numbers", async () => {
      const [snap, prot] = await Promise.all([adapter.snapshot(), protocol(v.id, me)]);
      assert.equal(snap.error, undefined);
      const weth = snap.positions.find((x) => x.label === "WETH supplied");
      const usdc = snap.positions.find((x) => x.label === "USDC debt");
      assert.equal(weth?.asset, "WETH");
      assert.ok(weth && rel(weth.usd, prot.collateralUsd), `${weth?.usd} vs ${prot.collateralUsd}`);
      assert.ok(usdc && rel(-usdc.usd, prot.debtUsd), `${usdc?.usd} vs ${prot.debtUsd}`);
      assert.ok(rel(snap.healthFactor!, prot.hf));
    });

    it("stops at simulation what the protocol would revert", async () => {
      const b = await adapter.build(act({ type: "borrow", asset: "USDC", amount: "50000" }) as LendingAction, ctx);
      const s = await adapter.simulate(b, ctx);
      assert.equal(s.pass, false);
      assert.match(s.detail, /would revert/);
    });

    it("holds a withdraw to the floor while debt is open, and reconciles an exact withdraw and a partial repay", async () => {
      const r = await p.execute(act({ type: "withdraw", amount: "max" }), ctx);
      assert.equal(failedGate(r), 4);
      assert.match(r.reason ?? "", /HF floor/);
      const ok = await p.preview(act({ type: "withdraw", amount: r.nearest! }), ctx);
      assert.equal(ok.status, "previewed", ok.reason);
      const withdrawn = await p.execute(act({ type: "withdraw", amount: "0.5" }), ctx);
      assert.equal(withdrawn.status, "executed", withdrawn.reason);
      assert.equal(withdrawn.fill?.amount, "0.5");
      const repaid = await p.execute(act({ type: "repay", asset: "USDC", amount: "500" }), ctx);
      assert.equal(repaid.status, "executed", repaid.reason);
      assert.equal(repaid.fill?.amount, "500");
    });

    it('repays "max", then withdraws "max" once no debt is left', async () => {
      const repaid = await p.execute(act({ type: "repay", asset: "USDC", amount: "max" }), ctx);
      assert.equal(repaid.status, "executed", repaid.reason);
      assert.equal(repaid.fill?.healthFactor, "no debt");
      assert.equal(await adapter.riskReducing(act({ type: "withdraw", amount: "max" }) as LendingAction), true);
      const withdrawn = await p.execute(act({ type: "withdraw", amount: "max" }), ctx);
      assert.equal(withdrawn.status, "executed", withdrawn.reason);
      assert.ok(Number(withdrawn.fill?.amount) >= 4.5);
      const [snap, prot] = await Promise.all([adapter.snapshot(), protocol(v.id, me)]);
      assert.deepEqual(snap.positions, []);
      assert.equal(prot.debtUsd, 0);
    });

    it("wraps every call in AgentAccount.execute in agent-account mode", async () => {
      const aa = getAddress("0x00000000000000000000000000000000000000aa");
      const wallet = createWalletClient({ chain: foundry, transport, account: privateKeyToAccount(generatePrivateKey()) });
      const wrapped = v.create({ publicClient: pc, sessionWallet: wallet, account: aa, deployment, executeVia: "agent-account" });
      const target = v.id === "aave-v3" ? deployment.aaveV3Pool : deployment.aaveV4Spoke;
      const unwrap = (data: `0x${string}`) => decodeFunctionData({ abi: agentAccountAbi, data }).args;

      const supply = (await wrapped.build(act({ amount: "1" }) as LendingAction, ctx)).payload as { calls: { to: Address; data: `0x${string}` }[] };
      assert.equal(supply.calls.length, 2);
      for (const c of supply.calls) assert.ok(isAddressEqual(c.to, aa));
      const [approveTo, approveValue, approveData] = unwrap(supply.calls[0].data);
      assert.ok(isAddressEqual(approveTo, token.weth));
      assert.equal(approveValue, 0n);
      assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: approveData }).args, [target, parseEther("1")]);
      const [supplyTo, , supplyData] = unwrap(supply.calls[1].data);
      assert.ok(isAddressEqual(supplyTo, target));
      const inner = decodeFunctionData({ abi: v.id === "aave-v3" ? v3PoolAbi : v4SpokeAbi, data: supplyData });
      assert.equal(inner.functionName, "supply");
      assert.deepEqual(inner.args, v.id === "aave-v3" ? [token.weth, parseEther("1"), aa, 0] : [0n, parseEther("1"), aa]);

      const borrow = (await wrapped.build(act({ type: "borrow", asset: "USDC", amount: "10" }) as LendingAction, ctx)).payload as { calls: { data: `0x${string}` }[] };
      const b = decodeFunctionData({ abi: v.id === "aave-v3" ? v3PoolAbi : v4SpokeAbi, data: unwrap(borrow.calls[0].data)[2] });
      assert.deepEqual(b.args, v.id === "aave-v3" ? [token.usdc, 10_000_000n, 2n, 0, aa] : [7n, 10_000_000n, aa]);
    });
  });
}
