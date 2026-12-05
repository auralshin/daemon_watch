import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SessionFactory, SessionInit, ToolCall, Turn } from "../agent/providers.ts";
import type { fakeLending } from "../sdk/testing/fakes.ts";
import { privateKeyToAccount } from "viem/accounts";
import { STANDARD_LIMITS, builtinLimits, loadMandate, mandateSigPath, signMandate } from "../core/mandate.ts";
import { redactSecrets } from "../security/secrets.ts";
import { createTradingSession, listSessions } from "./session.ts";

const clock = { now: () => Date.parse("2026-12-05T00:00:00Z") };
const LEND = { supply: ["WETH", "USDC"], borrow: ["USDC"], min_health_factor: 1.6, max_borrow_usd: 20_000, max_trade_usd: 10_000 };

/** A home directory as `mandate init` would leave it, plus one extension venue backed by the in-memory lending fake. */
function home() {
  const dir = mkdtempSync(join(tmpdir(), "mandate-home-"));
  const mandate = JSON.parse(readFileSync(new URL("../../mandate.json", import.meta.url), "utf8"));
  writeFileSync(join(dir, "mandate.json"), JSON.stringify({ ...mandate, venues: { "fake-lend": LEND } }));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: ["fake-lend"] }));
  mkdirSync(join(dir, "extensions"));
  const ext = join(dir, "extensions", "fake-lend.ts");
  writeFileSync(
    ext,
    [
      `import { defineExtension, defineVenue, lendingVenue } from ${JSON.stringify(new URL("../sdk/index.ts", import.meta.url).href)};`,
      `import { fakeLending } from ${JSON.stringify(new URL("../sdk/testing/fakes.ts", import.meta.url).href)};`,
      "export const fake = fakeLending();",
      "export const seen = { apiKey: undefined };",
      'const venue = defineVenue({ id: "fake-lend", kind: "lending", label: "Fake lending", create: (ctx) => ((seen.apiKey = ctx.secrets.get("apiKey")), lendingVenue(ctx, fake.connector)) });',
      'export default defineExtension({ venues: [venue], prompts: ["fake-lend lists WETH and USDC."] });',
    ].join("\n"),
  );
  return { dir, ext: pathToFileURL(ext).href };
}

let n = 0;
const call = (name: string, input: unknown): ToolCall => ({ id: `c${n++}`, name, input });
const calls = (...c: ToolCall[]): Turn => ({ text: "", calls: c });
const answer = (text: string): Turn => ({ text, calls: [] });
const supply = (amount: string) => ({ venue: "fake-lend", type: "supply", asset: "WETH", amount, enabled: null, rationale: null });

function scripted(...runs: Turn[][]) {
  const inits: SessionInit[] = [];
  const driver: SessionFactory = (init) => {
    const turns = runs[inits.length] ?? [];
    inits.push(init);
    let i = 0;
    return { turn: async () => turns[i++] ?? answer("done") };
  };
  return { driver, inits };
}

describe("createTradingSession", () => {
  it("executes a small action, holds a large one, and executes it after approve()", async () => {
    const h = home();
    const fake = scripted([
      calls(call("preview_action", { action: supply("0.1") })),
      calls(call("execute_action", { action: supply("0.1") })),
      calls(call("preview_action", { action: supply("2") })),
      calls(call("execute_action", { action: supply("2") })),
      answer("Supplied 0.1 WETH. Supplying 2 WETH waits for a human."),
    ]);
    const s = await createTradingSession({ home: h.dir, model: "claude-opus-5-5", driver: fake.driver, clock });
    const { fake: venue } = (await import(h.ext)) as { fake: ReturnType<typeof fakeLending> };
    const events: { text: string[]; steps: string[]; approvals: { id: string; summary: string; usd: number }[]; finals: string[] } = { text: [], steps: [], approvals: [], finals: [] };
    s.on("text", (t) => events.text.push(t));
    s.on("step", (st) => events.steps.push(st.tool));
    s.on("approval", (a) => events.approvals.push(a));
    s.on("finish", (r) => events.finals.push(r.final));

    const r = await s.prompt("Supply 0.1 WETH, then 2 WETH, on fake-lend.");
    assert.equal(s.env, "paper");
    assert.deepEqual(s.venues, [{ id: "fake-lend", kind: "lending" }]);
    assert.match(fake.inits[0].system, /Venues connected: fake-lend \(lending: supply, withdraw, borrow, repay, collateral\)/);
    assert.match(fake.inits[0].system, /installed extensions[^\n]*\nfake-lend lists WETH and USDC\./);
    assert.match(r.steps[1].output, /"status":"executed"/);
    assert.match(r.steps[3].output, /"status":"needs-approval"/);
    assert.equal(venue.sent.length, 1);
    assert.deepEqual(events.steps, ["preview_action", "execute_action", "preview_action", "execute_action"]);
    assert.deepEqual(events.text, [r.final]);
    assert.deepEqual(events.finals, [r.final]);
    assert.equal(events.approvals.length, 1);
    assert.equal(events.approvals[0].usd, 6_000);
    assert.match(events.approvals[0].summary, /supply 2 WETH on fake-lend/);

    const approved = await s.approve(events.approvals[0].id);
    assert.equal(approved.status, "executed");
    assert.equal(venue.sent.length, 2);

    const lines = readFileSync(join(h.dir, "sessions", `${s.id}.jsonl`), "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.doesNotMatch(lines.join("\n"), /gates|needs-approval|preview/);
    s.dispose();

    const resumed = await createTradingSession({ home: h.dir, model: "claude-opus-5-5", driver: scripted().driver, clock, resume: s.id });
    assert.deepEqual(resumed.history, [{ role: "user", text: "Supply 0.1 WETH, then 2 WETH, on fake-lend." }, { role: "assistant", text: r.final }]);
    assert.deepEqual(listSessions({ home: h.dir }).map((x) => [x.id, x.messages]), [[s.id, 2]]);
  });

  it("fails closed without a mandate, and on a mandate block for a venue that is not installed", async () => {
    const h = home();
    writeFileSync(join(h.dir, "mandate.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(h.dir, "mandate.json"), "utf8")), venues: { "not-installed": LEND } }));
    await assert.rejects(createTradingSession({ home: h.dir, model: "claude-opus-5-5", driver: scripted().driver }), /not-installed", which is not installed/);
    await assert.rejects(createTradingSession({ home: mkdtempSync(join(tmpdir(), "mandate-empty-")), model: "claude-opus-5-5" }), /no mandate at .*run `mandate init`/);
  });

  it("gives venues their auth.json secrets in live mode only; paper has no venue keys", async () => {
    const h = home();
    writeFileSync(join(h.dir, "auth.json"), JSON.stringify({ venues: { "fake-lend": { apiKey: "venue-secret-123" } } }));
    writeFileSync(join(h.dir, "config.json"), JSON.stringify({ enabled: ["fake-lend"], requireSigned: false }));
    const { seen } = (await import(h.ext)) as { seen: { apiKey?: string } };
    await createTradingSession({ home: h.dir, model: "claude-opus-5-5", driver: scripted().driver, clock });
    assert.equal(seen.apiKey, undefined);
    await createTradingSession({ home: h.dir, env: "live", model: "claude-opus-5-5", driver: scripted().driver, clock });
    assert.equal(seen.apiKey, "venue-secret-123");
  });

  it("refuses a mainnet venue in live mode unless config.json allows mainnet", async () => {
    const h = home();
    writeFileSync(join(h.dir, "config.json"), JSON.stringify({ enabled: ["fake-lend", "hyperliquid"], venues: { hyperliquid: { mode: "live", network: "mainnet" } } }));
    await assert.rejects(createTradingSession({ home: h.dir, env: "live", model: "claude-opus-5-5", driver: scripted().driver }), /allowMainnet/);
    writeFileSync(join(h.dir, "config.json"), JSON.stringify({ enabled: ["fake-lend"], requireSigned: false, venues: { "fake-lend": { network: "mainnet", mode: "paper" } } }));
    await assert.rejects(createTradingSession({ home: h.dir, env: "live", model: "claude-opus-5-5", driver: scripted().driver }), /allowMainnet/);
  });

  it("skips a venue that needs an EVM chain in paper and says so in warnings", async () => {
    const h = home();
    writeFileSync(join(h.dir, "extensions", "evm.ts"), `import { defineVenue, requireEvm } from ${JSON.stringify(new URL("../sdk/index.ts", import.meta.url).href)};\nexport default defineVenue({ id: "evm-lend", kind: "lending", label: "EVM", create: (ctx) => requireEvm(ctx) && null });\n`);
    writeFileSync(join(h.dir, "config.json"), JSON.stringify({}));
    const s = await createTradingSession({ home: h.dir, model: "claude-opus-5-5", driver: scripted().driver, clock });
    assert.deepEqual(s.venues.map((v) => v.id).includes("evm-lend"), false);
    assert.ok(s.warnings.some((w) => w.startsWith("venue evm-lend needs an EVM chain")), s.warnings.join("; "));
  });

  it("refuses a signed mandate older than one this home already accepted", async () => {
    const h = home();
    const owner = privateKeyToAccount(`0x${"42".repeat(32)}`);
    writeFileSync(join(h.dir, "config.json"), JSON.stringify({ enabled: ["fake-lend"], owner: owner.address }));
    const signAt = async (version: number) => {
      const file = join(h.dir, "mandate.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version }));
      const { mandate, hash } = loadMandate(file, (id) => (id === "fake-lend" ? STANDARD_LIMITS.lending : builtinLimits(id)));
      writeFileSync(mandateSigPath(file), JSON.stringify(await signMandate({ mandateHash: hash, mandate, chainId: 1, account: owner.address, registry: owner.address, owner })));
    };
    await signAt(3);
    await createTradingSession({ home: h.dir, env: "live", model: "claude-opus-5-5", driver: scripted().driver, clock });
    await signAt(2);
    await assert.rejects(createTradingSession({ home: h.dir, env: "live", model: "claude-opus-5-5", driver: scripted().driver, clock }), /version 2 is older than version 3/);
  });

  it("checks the model against the provider's list even with a custom driver, and needs credentials without one", async () => {
    const h = home();
    await assert.rejects(createTradingSession({ home: h.dir, model: "made-up-model", driver: scripted().driver, clock }), /model made-up-model is not enabled for anthropic/);
    await assert.rejects(createTradingSession({ home: h.dir, model: "claude-opus-5-5", clock }), /no anthropic credentials/);
    await createTradingSession({ home: h.dir, model: "claude-opus-5-5", apiKey: "sdk-api-key-0123456789", clock });
    assert.equal(redactSecrets("key sdk-api-key-0123456789"), "key [redacted]");
  });

  it("loads extension folders like the CLI, and never a test file", async () => {
    const h = home();
    writeFileSync(join(h.dir, "extensions", "boom.test.ts"), 'throw new Error("a test file was loaded");');
    mkdirSync(join(h.dir, "extensions", "folder-venue"));
    const sdk = JSON.stringify(new URL("../sdk/index.ts", import.meta.url).href);
    const fakes = JSON.stringify(new URL("../sdk/testing/fakes.ts", import.meta.url).href);
    writeFileSync(join(h.dir, "extensions", "folder-venue", "index.ts"), `import { defineVenue, lendingVenue } from ${sdk};\nimport { fakeLending } from ${fakes};\nconst f = fakeLending();\nexport default defineVenue({ id: "folder-lend", kind: "lending", label: "Folder", create: (ctx) => lendingVenue(ctx, f.connector) });\n`);
    writeFileSync(join(h.dir, "config.json"), JSON.stringify({ enabled: ["fake-lend", "folder-lend"] }));
    const s = await createTradingSession({ home: h.dir, model: "claude-opus-5-5", driver: scripted().driver, clock });
    assert.deepEqual(s.venues.map((v) => v.id).sort(), ["fake-lend", "folder-lend"]);
  });

  it("needs allowMainnet for an EVM deployment on any chain but a known testnet", async () => {
    const h = home();
    const evm = (chainId: number) => ({ account: "0x1111111111111111111111111111111111111111", deployment: { chainId }, publicClient: { getChainId: async () => chainId } }) as unknown as Parameters<typeof createTradingSession>[0] extends infer O ? O extends { evm?: infer E } ? E : never : never;
    await assert.rejects(createTradingSession({ home: h.dir, env: "fork", evm: evm(8453), model: "claude-opus-5-5", driver: scripted().driver, clock }), /chain 8453, which is not a known testnet/);
    await createTradingSession({ home: h.dir, env: "fork", evm: evm(31337), model: "claude-opus-5-5", driver: scripted().driver, clock });
  });

  it("requires an owner-signed mandate in live", async () => {
    const h = home();
    writeFileSync(join(h.dir, "config.json"), JSON.stringify({ enabled: ["fake-lend"], owner: "0x2222222222222222222222222222222222222222" }));
    await assert.rejects(createTradingSession({ home: h.dir, env: "live", model: "claude-opus-5-5", driver: scripted().driver, clock }), /mandate signature required/);
  });
});
