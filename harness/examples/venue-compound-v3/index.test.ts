// Fork tests for the Compound v3 plugin: the real Comet USDC market on an anvil mainnet fork (port 8670, block 26516394),
// through the conformance battery and the real gate pipeline. Skipped when MAINNET_RPC_URL is unset.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createPublicClient, createTestClient, createWalletClient, decodeFunctionData, encodeAbiParameters, erc20Abi, getAddress, http, keccak256, parseAbi, parseEther, parseUnits, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { LendingLimitsSchema, type ActorContext, type LendingAction, type VenueAdapter, type VenueContext } from "mandate-harness/sdk";
import { instantiate, pluginSet } from "mandate-harness/sdk/loader";
import { venueConformance } from "mandate-harness/sdk/testing";
// Test-only: the gate pipeline itself, which the SDK does not export.
import { createPipeline } from "../../src/core/pipeline.ts";
import { parseMandate } from "../../src/core/mandate.ts";
import type { Pipeline, Portfolio } from "../../src/core/types.ts";
import { ApprovalStore } from "../../src/security/approvals.ts";
import plugin, { COMET, cometAbi } from "./index.ts";

const RPC = process.env.MAINNET_RPC_URL;
const FORK = "http://127.0.0.1:8670";
const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const venue = plugin.id;
const LIMITS = { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 1_000_000, max_trade_usd: 1_000_000 };
const clock = { now: () => Date.now() };
type Evm = NonNullable<VenueContext["evm"]>;

const forkUp = () =>
  fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' }).then((r) => r.ok, () => false);
if (RPC && !(await forkUp())) {
  const anvil = spawn("anvil", ["--fork-url", RPC, "--fork-block-number", "26516394", "--chain-id", "31337", "--port", "8670", "--silent"], { stdio: "ignore" });
  after(() => anvil.kill());
  // An unhandled spawn error would print spawnargs, and with them the RPC URL and any key inside it.
  let failed: string | undefined;
  anvil.on("error", (e: NodeJS.ErrnoException) => (failed = e.code ?? "error"));
  for (let i = 0; i < 150 && !failed && !(await forkUp()); i++) await new Promise((r) => setTimeout(r, 200));
  if (failed) throw new Error(`anvil did not start (${failed}); install Foundry or run a fork on port 8670`);
}

const transport = http(FORK);
const pc = createPublicClient({ chain: foundry, transport, pollingInterval: 1000 });
const tc = createTestClient({ chain: foundry, mode: "anvil", transport });
// Conformance builds a fresh adapter per case, so faults live in the client: reads fail, or receipts lose their events.
const faults = { data: false, receipts: false };
const client = new Proxy(pc, {
  get(t, k, r) {
    if (faults.data && (k === "readContract" || k === "simulateCalls")) return async () => { throw new Error("RPC unreachable (test fault)"); };
    if (faults.receipts && k === "waitForTransactionReceipt") return async (a: Parameters<typeof t.waitForTransactionReceipt>[0]) => ({ ...(await t.waitForTransactionReceipt(a)), logs: [] });
    return Reflect.get(t, k, r);
  },
});

async function funded() {
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = createWalletClient({ chain: foundry, transport, account });
  await tc.setBalance({ address: account.address, value: parseEther("100") });
  await pc.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: WETH, abi: parseAbi(["function deposit() payable"]), functionName: "deposit", value: parseEther("10") }) });
  // USDC keeps balances in mapping slot 9
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account.address, 9n]));
  await tc.setStorageAt({ address: USDC, index: slot, value: toHex(parseUnits("5000", 6), { size: 32 }) });
  return wallet;
}
const evmFor = (wallet: Evm["sessionWallet"], executeVia: Evm["executeVia"] = "direct"): Evm => ({
  publicClient: client,
  sessionWallet: wallet,
  account: wallet.account.address,
  executeVia,
  serial: (fn) => fn(),
  deployment: {} as Evm["deployment"], // the plugin never reads the harness deployment
});

if (!RPC) {
  it("compound-v3 on a mainnet fork", { skip: "MAINNET_RPC_URL is unset" }, () => {});
} else {
  const cw = await funded();
  venueConformance(plugin, {
    limits: LIMITS,
    context: { account: cw.account.address, env: "live", evm: evmFor(cw) },
    actions: {
      ok: { venue, type: "supply", asset: "WETH", amount: "0.01" },
      outOfScope: { venue, type: "borrow", asset: "WETH", amount: "1" },
      reducing: { venue, type: "repay", asset: "USDC", amount: "1" },
      foreignDestination: { venue, type: "supply", asset: "WETH", amount: "0.01", onBehalfOf: "0x000000000000000000000000000000000000dEaD" },
    },
    breakData: (on) => (faults.data = on),
    breakReconcile: (on) => (faults.receipts = on),
  });

  describe("compound-v3 on the fork, through the gate pipeline", () => {
    const portfolio: Portfolio = { asOf: 0, navUsd: 0, grossExposureUsd: 0, venues: [], exposure: [], risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" } };
    const mandate = parseMandate(
      {
        mandate_id: "compound-fork", version: 1, agent_id: "fork-agent", ens_name: "fork.eth", approved_by: ["fork-test"], expires: "2099-01-01T00:00:00Z",
        portfolio: { max_drawdown_24h_pct: 10, max_gross_exposure_usd: 1e9, max_daily_turnover_usd: 1e9, auto_approve_below_usd: 1e9, max_actions_per_minute: 1000 },
        venues: { [venue]: LIMITS },
      },
      (id) => (id === venue ? LendingLimitsSchema : undefined),
    );
    const ctx: ActorContext = { actor: "fork-test", env: "live", clock, mandate, mandateHash: `0x${"00".repeat(32)}` };
    const act = (x: Partial<LendingAction>) => ({ venue, type: "supply", asset: "WETH", amount: "1", ...x }) as LendingAction;
    const failedGate = (r: { gates: { n: number; pass: boolean }[] }) => r.gates.find((g) => !g.pass)?.n;
    let me: Address;
    let adapter: VenueAdapter;
    let p: Pipeline;
    const debt = () => pc.readContract({ address: COMET, abi: cometAbi, functionName: "borrowBalanceOf", args: [me] });

    before(async () => {
      const wallet = await funded();
      me = wallet.account.address;
      const reg = instantiate(pluginSet([plugin]), { env: "live", clock, account: me, evm: evmFor(wallet) });
      adapter = reg[venue]!;
      p = createPipeline({ adapters: reg, approvals: new ApprovalStore(clock.now), portfolio: async () => portfolio, dryRun: false });
    });

    it("supplies WETH as collateral", async () => {
      const r = await p.execute(act({ amount: "5" }), ctx);
      assert.equal(r.status, "executed", r.reason);
      assert.equal(r.fill?.amount, "5");
      assert.equal(await pc.readContract({ address: COMET, abi: cometAbi, functionName: "collateralBalanceOf", args: [me, WETH] }), parseEther("5"));
    });

    it("borrows USDC within the HF floor", async () => {
      const r = await p.execute(act({ type: "borrow", asset: "USDC", amount: "2000" }), ctx);
      assert.equal(r.status, "executed", r.reason);
      assert.equal(r.fill?.amount, "2000");
      const owed = await debt();
      assert.ok(owed >= parseUnits("2000", 6) && owed < parseUnits("2000.01", 6), `debt ${owed}`);
      assert.ok((await adapter.snapshot()).healthFactor! > LIMITS.min_health_factor);
    });

    it("rejects a borrow past the HF floor at gate 4, with a nearest amount that passes Comet's simulation", async () => {
      const weth = (await adapter.snapshot()).positions.find((x) => x.label === "WETH supplied");
      assert.ok(weth && weth.usd > 0);
      const r = await p.execute(act({ type: "borrow", asset: "USDC", amount: String(Math.ceil(weth.usd)) }), ctx);
      assert.equal(r.status, "rejected");
      assert.equal(failedGate(r), 4);
      assert.match(r.reason ?? "", /HF floor/);
      const nearest = r.nearest?.replace(/^amount /, "") ?? "";
      assert.ok(Number(nearest) > 0, r.nearest);
      const ok = await p.preview(act({ type: "borrow", asset: "USDC", amount: nearest }), ctx);
      assert.equal(ok.status, "previewed", ok.reason);
      assert.equal(ok.gates.length, 6);
    });

    it("stops a collateral switch at gate 1 and a base withdraw that would borrow at build", async () => {
      const r = await p.preview(act({ type: "collateral", amount: "0", enabled: false }), ctx);
      assert.equal(failedGate(r), 1);
      assert.match(r.reason ?? "", /does not accept collateral/);
      await assert.rejects(adapter.build(act({ type: "withdraw", asset: "USDC", amount: "10" }), ctx), /would borrow/);
    });

    it('repays an exact amount, then "max", and clamps a repay above the debt to the debt', async () => {
      const part = await p.execute(act({ type: "repay", asset: "USDC", amount: "500" }), ctx);
      assert.equal(part.status, "executed", part.reason);
      assert.equal(part.fill?.amount, "500");
      const left = await debt();
      assert.ok(left >= parseUnits("1500", 6) && left < parseUnits("1500.01", 6), `debt ${left}`);
      const rest = await p.execute(act({ type: "repay", asset: "USDC", amount: "max" }), ctx);
      assert.equal(rest.status, "executed", rest.reason);
      assert.equal(await debt(), 0n);
      assert.equal((await p.execute(act({ type: "borrow", asset: "USDC", amount: "150" }), ctx)).status, "executed");
      const over = await p.execute(act({ type: "repay", asset: "USDC", amount: "1000" }), ctx);
      assert.equal(over.status, "executed", over.reason);
      assert.ok(Number(over.fill?.amount) >= 150 && Number(over.fill?.amount) < 150.01, over.fill?.amount as string);
      assert.equal(await debt(), 0n);
    });

    it('supplies USDC and withdraws it with "max", then withdraws the WETH with "max"', async () => {
      const supplied = await p.execute(act({ asset: "USDC", amount: "300" }), ctx);
      assert.equal(supplied.status, "executed", supplied.reason);
      assert.equal(supplied.fill?.amount, "300");
      const usdc = await p.execute(act({ type: "withdraw", asset: "USDC", amount: "max" }), ctx);
      assert.equal(usdc.status, "executed", usdc.reason);
      assert.equal(await pc.readContract({ address: COMET, abi: cometAbi, functionName: "balanceOf", args: [me] }), 0n);
      assert.equal(await debt(), 0n);
      const withdrawn = await p.execute(act({ type: "withdraw", amount: "max" }), ctx);
      assert.equal(withdrawn.status, "executed", withdrawn.reason);
      assert.equal(withdrawn.fill?.amount, "5");
      assert.deepEqual((await adapter.snapshot()).positions, []);
    });

    it("wraps every call in AgentAccount.execute in agent-account mode", async () => {
      const aa = getAddress("0x00000000000000000000000000000000000000aa");
      const wallet = createWalletClient({ chain: foundry, transport, account: privateKeyToAccount(generatePrivateKey()) });
      const wrapped = plugin.create({ id: venue, label: plugin.label, env: "live", clock, settings: undefined, secrets: { get: () => undefined }, account: aa, evm: { ...evmFor(wallet, "agent-account"), account: aa } });
      const { calls } = (await wrapped.build(act({ amount: "1" }), ctx)).payload as { calls: { to: Address; data: Hex }[] };
      const unwrap = (data: Hex) => decodeFunctionData({ abi: parseAbi(["function execute(address target, uint256 value, bytes data) returns (bytes)"]), data }).args;
      assert.equal(calls.length, 2);
      for (const c of calls) assert.equal(c.to, aa);
      const [approveTo, value, approve] = unwrap(calls[0].data);
      assert.equal(approveTo, WETH);
      assert.equal(value, 0n);
      assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: approve }).args, [COMET, parseEther("1")]);
      const [supplyTo, , supply] = unwrap(calls[1].data);
      assert.equal(supplyTo, COMET);
      assert.deepEqual(decodeFunctionData({ abi: cometAbi, data: supply }), { functionName: "supply", args: [WETH, parseEther("1")] });
    });
  });
}
