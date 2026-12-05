import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthSchema, applyProvider, ensureHome, homeDir, mainnetVenue, mask, paths, readAuth, readConfig, resolveProvider, writeAuth } from "./home.ts";

const tmp = () => paths(join(mkdtempSync(join(tmpdir(), "mandate-home-")), "home"));
const empty = AuthSchema.parse({});

describe("home directory", () => {
  it("is MANDATE_HOME when set, else ~/.mandate", () => {
    assert.equal(homeDir({ MANDATE_HOME: "/x/y" }), "/x/y");
    assert.match(homeDir({}), /\.mandate$/);
  });

  it("creates every folder private to the user", () => {
    const p = tmp();
    ensureHome(p);
    for (const d of [p.home, p.extensions, p.packages, p.sessions, p.data]) {
      assert.ok(statSync(d).isDirectory(), d);
      assert.equal(statSync(d).mode & 0o077, 0, d);
    }
  });

  it("reads defaults when config.json is missing", () => {
    const c = readConfig(tmp());
    assert.deepEqual([c.env, c.provider, c.enabled, c.allowMainnet], ["paper", "anthropic", ["hyperliquid"], false]);
  });

  it("writes auth.json 0600, and again over a wider file", () => {
    const p = tmp();
    ensureHome(p);
    writeAuth(p, { ...empty, providers: { anthropic: { apiKey: "sk-ant-test-123456" } } });
    assert.equal(statSync(p.auth).mode & 0o777, 0o600);
    chmodSync(p.auth, 0o644);
    assert.equal(statSync(p.auth).mode & 0o777, 0o644);
    writeAuth(p, { ...empty, venues: { hyperliquid: { agentKey: "0xabc" } } });
    assert.equal(statSync(p.auth).mode & 0o777, 0o600);
    assert.equal(readAuth(p).venues.hyperliquid.agentKey, "0xabc");
    assert.ok(!existsSync(`${p.auth}.${process.pid}.tmp`));
  });

  it("refuses to save a malformed entry without echoing the value", () => {
    const p = tmp();
    const bad = { ...empty, providers: { oss: { baseUrl: "not a url SECRET-VALUE" } } };
    assert.throws(() => writeAuth(p, bad), (e: Error) => /providers\.oss\.baseUrl/.test(e.message) && !e.message.includes("SECRET-VALUE"));
  });
});

describe("key precedence: flag > auth.json > env", () => {
  const auth = { ...empty, providers: { anthropic: { apiKey: "from-auth" }, oss: { baseUrl: "http://auth.local/v1" } } };
  const env = { ANTHROPIC_API_KEY: "from-env", OPENAI_API_KEY: "openai-env", OSS_BASE_URL: "http://env.local/v1" };

  it("uses the flag over everything", () => {
    assert.deepEqual(resolveProvider("anthropic", auth, env, { apiKey: "from-flag" }).apiKey, { value: "from-flag", source: "flag" });
  });
  it("uses auth.json over the environment", () => {
    assert.deepEqual(resolveProvider("anthropic", auth, env).apiKey, { value: "from-auth", source: "auth.json" });
    assert.deepEqual(resolveProvider("oss", auth, env).baseUrl, { value: "http://auth.local/v1", source: "auth.json" });
  });
  it("falls back to the environment, then to nothing", () => {
    assert.deepEqual(resolveProvider("openai", auth, env).apiKey, { value: "openai-env", source: "env" });
    assert.equal(resolveProvider("openai", empty, {}).apiKey, undefined);
  });
  it("puts the resolved key and model where the provider drivers read them", () => {
    const out: NodeJS.ProcessEnv = { OSS_MODELS: "a" };
    applyProvider("oss", "b", resolveProvider("oss", auth, env), out);
    assert.deepEqual([out.OSS_BASE_URL, out.OSS_MODELS], ["http://auth.local/v1", "b,a"]);
  });
});

describe("mainnetVenue", () => {
  it("lets only Hyperliquid's paper mode off the mainnet guard; a plugin's mode setting does not count", () => {
    assert.equal(mainnetVenue(["hyperliquid"], { hyperliquid: { network: "mainnet", mode: "paper" } }), undefined);
    assert.equal(mainnetVenue(["hyperliquid"], { hyperliquid: { network: "mainnet", mode: "live" } }), "hyperliquid");
    assert.equal(mainnetVenue(["net-perp"], { "net-perp": { network: "mainnet", mode: "paper" } }), "net-perp");
  });
});

describe("mask", () => {
  it("never shows more than five characters of a key", () => {
    assert.equal(mask("sk-ant-api03-abcdefghijklmnop"), "sk-…op");
    assert.equal(mask("short"), "•••••");
    assert.ok(!mask("0x" + "ab".repeat(32)).includes("abab"));
  });
});

it("readConfig names the file when it is not JSON", () => {
  const p = tmp();
  ensureHome(p);
  writeFileSync(p.config, "{nope");
  assert.throws(() => readConfig(p), new RegExp(`${p.config.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not valid JSON`));
});

it("readAuth never quotes the broken file, so no key fragment reaches the message", () => {
  const p = tmp();
  ensureHome(p);
  writeFileSync(p.auth, '{"providers":{"anthropic":{"apiKey":sk-ant-FAKE-0123456789}}}');
  assert.throws(() => readAuth(p), (e: Error) => /is not valid JSON/.test(e.message) && !e.message.includes("sk-ant") && !e.message.includes("FAKE"));
});
