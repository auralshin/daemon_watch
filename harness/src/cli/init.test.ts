import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256 } from "viem";
import { isExpired, loadMandate } from "../core/mandate.ts";
import { createTradingSession } from "../host/session.ts";
import { AuthSchema, ConfigSchema, paths, readAuth, readConfig } from "../host/home.ts";
import { init, type InitIo } from "./init.ts";

const NOW = Date.parse("2026-11-29T00:00:00Z");
const tmp = () => paths(join(mkdtempSync(join(tmpdir(), "mandate-init-")), "home"));
const silent: InitIo = { ask: async () => assert.fail("--yes must not ask"), secret: async () => assert.fail("--yes must not ask"), log: () => {} };

describe("mandate init --yes", () => {
  it("writes a valid paper config, an empty 0600 auth.json and a conservative mandate", async () => {
    const p = tmp();
    const r = await init(p, { yes: true, io: silent, now: NOW });
    assert.deepEqual(r.created, [p.config, p.auth, p.mandate]);

    const config = ConfigSchema.parse(JSON.parse(readFileSync(p.config, "utf8")));
    assert.deepEqual([config.env, config.enabled, config.allowMainnet, config.dryRun], ["paper", ["hyperliquid"], false, false]);
    assert.equal(statSync(p.auth).mode & 0o777, 0o600);
    assert.deepEqual(AuthSchema.parse(JSON.parse(readFileSync(p.auth, "utf8"))), { providers: {}, venues: {}, evm: {}, notify: {} });

    const { mandate, hash } = loadMandate(p.mandate);
    assert.equal(hash, r.mandateHash);
    assert.equal(hash, keccak256(readFileSync(p.mandate)));
    assert.ok(!isExpired(mandate, NOW));
    assert.ok(isExpired(mandate, NOW + 91 * 86_400_000), "expires within 90 days");
    assert.ok(mandate.portfolio.auto_approve_below_usd <= 250 && mandate.portfolio.max_drawdown_24h_pct <= 2);
    assert.deepEqual(Object.keys(mandate.venues).sort(), ["aave-v3", "aave-v4", "hyperliquid", "uniswap-v4"]);
    assert.ok((mandate.venues.hyperliquid?.max_leverage ?? 99) <= 2);
  });

  it("is readable by createTradingSession, which reads the same files", async () => {
    const p = tmp();
    await init(p, { yes: true, io: silent, now: Date.now() });
    const s = await createTradingSession({ home: p.home, driver: () => ({ turn: async () => ({ text: "ok", calls: [] }) }) });
    assert.deepEqual([s.env, s.venues], ["paper", [{ id: "hyperliquid", kind: "perp" }]]);
    s.dispose();
  });

  it("keeps existing files: a signed mandate is never overwritten", async () => {
    const p = tmp();
    await init(p, { yes: true, io: silent, now: NOW });
    writeFileSync(p.mandate, readFileSync(p.mandate, "utf8").replace('"version": 1', '"version": 7'));
    const before = readFileSync(p.mandate);
    const r = await init(p, { yes: true, io: silent, now: NOW });
    assert.deepEqual(r.created, []);
    assert.deepEqual(readFileSync(p.mandate), before);
  });
});

describe("mandate init (interactive)", () => {
  it("asks for the provider, model, environment and key, and saves the key 0600", async () => {
    const p = tmp();
    const answers = ["oss", "qwen3-32b", "paper", "http://127.0.0.1:11434/v1"];
    const io: InitIo = { ask: async () => answers.shift() ?? "", secret: async () => "oss-key-123456", log: () => {} };
    await init(p, { yes: false, io, now: NOW, env: {} });
    const c = readConfig(p);
    assert.deepEqual([c.provider, c.model, c.env], ["oss", "qwen3-32b", "paper"]);
    assert.deepEqual(readAuth(p).providers.oss, { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "oss-key-123456" });
    assert.equal(statSync(p.auth).mode & 0o777, 0o600);
  });

  it("rejects an unknown provider before writing anything", async () => {
    const p = tmp();
    const io: InitIo = { ask: async () => "acme", secret: async () => "", log: () => {} };
    await assert.rejects(init(p, { yes: false, io, now: NOW }), /unknown provider "acme"/);
  });
});
