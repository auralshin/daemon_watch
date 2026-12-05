import "../cli/resolve.ts";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { encodeAbiParameters, parseAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { STANDARD_LIMITS, builtinLimits, loadMandate, mandateSigPath, signMandate } from "../core/mandate.ts";
import { redactSecrets } from "../security/secrets.ts";
import { AuthSchema, ConfigSchema, ensureHome, paths, type Paths } from "./home.ts";
import { createHost } from "./host.ts";
import { mandateTemplate } from "../cli/init.ts";

const LEND = { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 20_000, max_trade_usd: 10_000 };
const OWNER_KEY = `0x${"42".repeat(32)}` as const;
const REGISTRY = "0x2222222222222222222222222222222222222222" as `0x${string}`;
const SESSION_KEY = `0x${"11".repeat(32)}`;
const ctx = { actor: "test", env: "paper" as const, clock: { now: () => Date.now() } };

/** A home with one extension venue, "probe", that records the secret it is handed. */
function home(): { p: Paths; ext: string } {
  const p = paths(join(mkdtempSync(join(tmpdir(), "mandate-host-")), "home"));
  ensureHome(p);
  const m = mandateTemplate(Date.now());
  writeFileSync(p.mandate, JSON.stringify({ ...m, portfolio: { ...m.portfolio, max_gross_exposure_usd: 1e6, max_daily_turnover_usd: 1e6 }, venues: { ...m.venues, probe: LEND } }));
  const ext = join(p.extensions, "probe.ts");
  writeFileSync(
    ext,
    [
      `import { defineVenue, lendingVenue } from "mandate-harness/sdk";`,
      `import { fakeLending } from "mandate-harness/sdk/testing/fakes";`,
      "export const fake = fakeLending();",
      "export const seen = { key: 'unset' };",
      'export default defineVenue({ id: "probe", kind: "lending", label: "Probe", create: (ctx) => ((seen.key = ctx.secrets.get("apiKey")), lendingVenue(ctx, fake.connector)) });',
    ].join("\n"),
  );
  return { p, ext };
}
const seen = async (ext: string) => ((await import(pathToFileURL(ext).href)) as { seen: { key: string | undefined } }).seen;
const auth = (o: object = {}) => AuthSchema.parse({ venues: { probe: { apiKey: "probe-secret-ABCDEFGH" } }, ...o });

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));
/** A JSON-RPC endpoint that answers eth_chainId with `id`, and eth_call as a registry whose policyVersion is `version`. */
async function rpc(id: number, version = 0n): Promise<string> {
  const mandateOf = encodeAbiParameters(parseAbiParameters("bool, bool, uint64, uint256, uint16, uint16, bytes32, uint256"), [true, false, version, 0n, 0, 0, `0x${"00".repeat(32)}`, 0n]);
  const s = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const q = JSON.parse(body) as { id: number; method: string };
      res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: q.method === "eth_call" ? mandateOf : `0x${id.toString(16)}` }));
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}
function deployment(dir: string, chainId: number): string {
  const file = join(dir, `deploy-${chainId}.json`);
  writeFileSync(file, JSON.stringify({ chainId, account: "0x1111111111111111111111111111111111111111" }));
  return file;
}

describe("createHost: paper means paper", () => {
  it("hands plugins no venue secrets in paper, and their own in fork", async () => {
    const h = home();
    await createHost({ paths: h.p, config: ConfigSchema.parse({ enabled: ["probe"] }), auth: auth(), env: {} });
    assert.equal((await seen(h.ext)).key, undefined);
    await createHost({ paths: h.p, config: ConfigSchema.parse({ env: "fork", enabled: ["probe"] }), auth: auth(), env: {} });
    assert.equal((await seen(h.ext)).key, "probe-secret-ABCDEFGH");
  });

  it("keeps Hyperliquid on paper outside live, whatever its settings say", async () => {
    const h = home();
    const config = ConfigSchema.parse({ enabled: ["hyperliquid"], venues: { hyperliquid: { mode: "live", network: "testnet" } } });
    const host = await createHost({ paths: h.p, config, auth: AuthSchema.parse({ venues: { hyperliquid: { agentKey: OWNER_KEY } } }), env: {} });
    assert.equal(host.adapters.hyperliquid?.env, "paper");
  });

  it("skips a venue that needs an EVM chain in paper, with a warning, but still stops on any other start failure", async () => {
    const h = home();
    const sdk = `import { defineVenue, requireEvm } from "mandate-harness/sdk";`;
    writeFileSync(join(h.p.extensions, "evm.ts"), `${sdk}\nexport default defineVenue({ id: "evm-lend", kind: "lending", label: "EVM", create: (ctx) => requireEvm(ctx) && null });\n`);
    const host = await createHost({ paths: h.p, config: ConfigSchema.parse({ enabled: ["probe", "evm-lend", "aave-v3"] }), auth: auth(), env: {} });
    assert.deepEqual(host.venues.map((v) => v.id), ["probe"]);
    assert.ok(["evm-lend", "aave-v3"].every((id) => host.warnings.some((w) => w.startsWith(`venue ${id} needs an EVM chain`))), host.warnings.join("; "));
    writeFileSync(join(h.p.extensions, "boom.ts"), `${sdk}\nexport default defineVenue({ id: "boom", kind: "lending", label: "Boom", create: () => { throw new Error("bad settings"); } });\n`);
    await assert.rejects(createHost({ paths: h.p, config: ConfigSchema.parse({ enabled: ["probe", "boom"] }), auth: auth(), env: {} }), /venue boom failed to start: bad settings/);
  });

  it("warns at start when other users can read auth.json", async () => {
    const h = home();
    const config = ConfigSchema.parse({ enabled: ["probe"] });
    writeFileSync(h.p.auth, "{}\n", { mode: 0o600 });
    assert.ok(!(await createHost({ paths: h.p, config, auth: auth(), env: {} })).warnings.some((w) => /auth\.json/.test(w)));
    chmodSync(h.p.auth, 0o644);
    assert.ok((await createHost({ paths: h.p, config, auth: auth(), env: {} })).warnings.some((w) => w.includes(`chmod 600 ${h.p.auth}`)));
  });

  it("registers auth.json values for redaction", async () => {
    const h = home();
    await createHost({ paths: h.p, config: ConfigSchema.parse({ enabled: ["probe"] }), auth: auth(), env: {} });
    assert.equal(redactSecrets("echoed probe-secret-ABCDEFGH back"), "echoed [redacted] back");
  });
});

describe("createHost: mainnet guards", () => {
  it("refuses a live venue set to mainnet unless allowMainnet is on", async () => {
    const h = home();
    const base = { env: "live", requireSigned: false, enabled: ["probe"], venues: { probe: { network: "mainnet" } } };
    await assert.rejects(createHost({ paths: h.p, config: ConfigSchema.parse(base), auth: auth(), env: {} }), /venue probe is set to mainnet.*allowMainnet/);
    // Fork hands plugins their keys too, so a mainnet plugin there is as real as in live.
    await assert.rejects(createHost({ paths: h.p, config: ConfigSchema.parse({ ...base, env: "fork" }), auth: auth(), env: {} }), /venue probe is set to mainnet/);
    await createHost({ paths: h.p, config: ConfigSchema.parse({ ...base, allowMainnet: true }), auth: auth(), env: {} });
    // Only Hyperliquid honours "mode"; a plugin's schema may drop it and trade mainnet.
    await assert.rejects(createHost({ paths: h.p, config: ConfigSchema.parse({ ...base, venues: { probe: { network: "mainnet", mode: "paper" } } }), auth: auth(), env: {} }), /venue probe is set to mainnet/);
  });

  it("needs allowMainnet for any chain but a known testnet, and the RPC must serve the deployment's chain", async () => {
    const h = home();
    const cfg = async (chainId: number, served: number, extra = {}) =>
      ConfigSchema.parse({ env: "fork", enabled: ["probe"], evm: { rpcUrl: await rpc(served), deployment: deployment(h.p.home, chainId) }, ...extra });
    const a = AuthSchema.parse({ evm: { sessionKey: SESSION_KEY } });
    await assert.rejects(createHost({ paths: h.p, config: await cfg(8453, 8453), auth: a, env: {} }), /chain 8453, which is not a known testnet.*allowMainnet/);
    await createHost({ paths: h.p, config: await cfg(8453, 8453, { allowMainnet: true }), auth: a, env: {} });
    await assert.rejects(createHost({ paths: h.p, config: await cfg(31337, 1), auth: a, env: {} }), /serves chain 1, but the deployment is for chain 31337/);
  });
});

describe("createHost: signed mandates", () => {
  it("requires the owner's signature in live and names the signer once it is there", async () => {
    const h = home();
    const owner = privateKeyToAccount(OWNER_KEY);
    const config = ConfigSchema.parse({ env: "live", enabled: ["probe"], owner: owner.address });
    await assert.rejects(createHost({ paths: h.p, config, auth: auth(), env: {} }), /mandate signature required/);
    const { mandate, hash } = loadMandate(h.p.mandate, (id) => builtinLimits(id) ?? STANDARD_LIMITS.lending);
    const sig = await signMandate({ mandateHash: hash, mandate, chainId: 31337, account: "0x1111111111111111111111111111111111111111", registry: REGISTRY, owner });
    writeFileSync(mandateSigPath(h.p.mandate), JSON.stringify(sig));
    const host = await createHost({ paths: h.p, config, auth: auth(), env: {} });
    assert.deepEqual(host.signature.ok && host.signature.signer, owner.address);
  });

  it("refuses an older signed mandate than this state dir accepted, and compares with the registry's version", async () => {
    const h = home();
    const owner = privateKeyToAccount(OWNER_KEY);
    const account = "0x1111111111111111111111111111111111111111";
    const signAt = async (version: number, registry = REGISTRY) => {
      writeFileSync(h.p.mandate, JSON.stringify({ ...JSON.parse(readFileSync(h.p.mandate, "utf8")), version }));
      const { mandate, hash } = loadMandate(h.p.mandate, (id) => builtinLimits(id) ?? STANDARD_LIMITS.lending);
      writeFileSync(mandateSigPath(h.p.mandate), JSON.stringify(await signMandate({ mandateHash: hash, mandate, chainId: 31337, account, registry, owner })));
    };
    const live = ConfigSchema.parse({ env: "live", enabled: ["probe"], owner: owner.address });
    await signAt(3);
    await createHost({ paths: h.p, config: live, auth: auth(), env: {} });
    await signAt(2);
    await assert.rejects(createHost({ paths: h.p, config: live, auth: auth(), env: {} }), /version 2 is older than version 3/);
    const dep = join(h.p.home, "deploy-registry.json");
    writeFileSync(dep, JSON.stringify({ chainId: 31337, account, registry: REGISTRY }));
    const fork = ConfigSchema.parse({ env: "fork", enabled: ["probe"], owner: owner.address, evm: { rpcUrl: await rpc(31337, 9n), deployment: dep } });
    const evmAuth = AuthSchema.parse({ evm: { sessionKey: SESSION_KEY } });
    const host = await createHost({ paths: h.p, config: fork, auth: evmAuth, env: {} });
    assert.ok(host.warnings.some((w) => /version 2 is older than the registry's policyVersion 9/.test(w)), host.warnings.join("; "));
    await signAt(10, "0x3333333333333333333333333333333333333333");
    const other = await createHost({ paths: h.p, config: fork, auth: evmAuth, env: {} });
    assert.ok(other.warnings.some((w) => /signed for registry 0x3333/.test(w)), other.warnings.join("; "));
  });

  it("only warns in paper", async () => {
    const h = home();
    const host = await createHost({ paths: h.p, config: ConfigSchema.parse({ enabled: ["probe"], owner: privateKeyToAccount(OWNER_KEY).address }), auth: auth(), env: {} });
    assert.equal(host.signature.ok, false);
    assert.ok(host.warnings.some((w) => /mandate not signed by the owner/.test(w)));
  });
});

describe("createHost: state survives a restart", () => {
  it("keeps a pending approval and the turnover log in data/state/<env>-<account>", async () => {
    const h = home();
    const config = ConfigSchema.parse({ enabled: ["probe"] });
    const supply = (amount: string) => ({ venue: "probe", type: "supply", asset: "WETH", amount });
    const one = await createHost({ paths: h.p, config, auth: auth(), env: {} });
    assert.equal(one.stateDir, join(h.p.data, "state", "paper-none"));
    const small = await one.pipeline.execute(supply("0.05"), { ...ctx, mandate: one.mandate, mandateHash: one.mandateHash });
    assert.equal(small.status, "executed", JSON.stringify(small.gates));
    const held = await one.pipeline.execute(supply("1"), { ...ctx, mandate: one.mandate, mandateHash: one.mandateHash });
    assert.equal(held.status, "needs-approval");
    assert.ok(existsSync(join(one.stateDir, "turnover.jsonl")));
    assert.match(readFileSync(join(one.stateDir, "turnover.jsonl"), "utf8"), /"usd":150/);
    const two = await createHost({ paths: h.p, config, auth: auth(), env: {} });
    assert.deepEqual(two.approvals.list().map((a) => [a.id, a.status]), [[held.approvalId, "pending"]]);
  });
});
