import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadMandate } from "../core/mandate.ts";
import { buildRunPrompt, familySettings, promptProfile, resolveFamily } from "./prompts.ts";

const { mandate, hash } = loadMandate(new URL("../../mandate.json", import.meta.url));

describe("resolveFamily", () => {
  it("maps Claude models by name, Fable to the Opus overlay, unknown Claude ids to Haiku", () => {
    assert.equal(resolveFamily("anthropic", "claude-opus-5-5"), "claude-opus");
    assert.equal(resolveFamily("anthropic", "claude-fable-5-2"), "claude-opus");
    assert.equal(resolveFamily("anthropic", "claude-sonnet-5-5"), "claude-sonnet");
    assert.equal(resolveFamily("anthropic", "claude-haiku-5-5"), "claude-haiku");
    assert.equal(resolveFamily("anthropic", "claude-next-1"), "claude-haiku");
  });
  it("maps every openai model to the OpenAI overlay", () => {
    assert.equal(resolveFamily("openai", "gpt-6.2-astra"), "openai-gpt");
  });
  it("sizes open models from the id, ignoring active-parameter counts", () => {
    const tier = (m: string) => resolveFamily("oss", m, undefined);
    assert.equal(tier("meta-llama/Llama-3.3-70B-Instruct"), "oss-large");
    assert.equal(tier("Qwen/Qwen3-235B-A22B-Instruct-2507"), "oss-large");
    assert.equal(tier("gpt-oss-120b"), "oss-large");
    assert.equal(tier("Qwen3-30B-A3B"), "oss-small");
    assert.equal(tier("gpt-oss:20b"), "oss-small");
    assert.equal(tier("mistral-small-3.2-24b"), "oss-small");
    assert.equal(tier("qwen2.5-72b-instruct"), "oss-large");
    assert.equal(tier("deepseek-v4-pro"), "oss-large");
    assert.equal(tier("some-new-model"), "oss-small");
  });
  it("lets OSS_TIER override the guess", () => {
    assert.equal(resolveFamily("oss", "gpt-oss:20b", "large"), "oss-large");
    assert.equal(resolveFamily("oss", "Llama-3.3-70B", "small"), "oss-small");
  });
});

describe("settings", () => {
  it("sends temperature only to open models that publish one", () => {
    assert.equal(familySettings("claude-opus", "claude-opus-5-5").temperature, undefined);
    assert.equal(familySettings("oss-small", "mistral-small-3.2-24b").temperature, 0.15);
    assert.equal(familySettings("oss-large", "Llama-3.3-70B").temperature, undefined);
  });
  it("gives small open models fewer executes and smaller results", () => {
    const s = familySettings("oss-small", "x");
    assert.equal(s.maxExecutes, 1);
    assert.equal(s.parallelTools, false);
    assert.ok(s.resultCap < familySettings("claude-opus", "claude-opus-5-5").resultCap);
  });
});

describe("buildRunPrompt", () => {
  let t = Date.parse("2026-12-05T10:00:00Z");
  const clock = { now: () => t };
  const opts = { provider: "anthropic" as const, model: "claude-sonnet-5-5", mandate, mandateHash: hash, clock };

  it("returns the same bytes for the whole run, even as the clock moves", () => {
    const p = buildRunPrompt(opts);
    const first = p.system;
    t += 3 * 86_400_000;
    assert.equal(p.system, first);
    assert.ok(Object.isFrozen(p));
    assert.match(first, /Today: 2026-12-05/);
    assert.ok(first.includes(`Run marker: ${p.marker}`));
    assert.ok(first.includes(hash));
  });

  it("uses a fresh marker per run but keeps the core and overlay bytes identical", () => {
    const a = buildRunPrompt(opts);
    const b = buildRunPrompt(opts);
    assert.notEqual(a.marker, b.marker);
    assert.match(a.marker, /^[0-9a-f]{16}$/);
    const prefix = (s: string) => s.slice(0, s.indexOf("## Run"));
    assert.equal(prefix(a.system), prefix(b.system));
    assert.equal(a.hash, b.hash);
    assert.equal(a.hash, promptProfile("anthropic", "claude-sonnet-5-5").hash);
  });

  it("assembles a different overlay per family", () => {
    const sys = (provider: "anthropic" | "openai" | "oss", model: string) => buildRunPrompt({ ...opts, provider, model }).system;
    assert.match(sys("anthropic", "claude-opus-5-5"), /Working style \(Claude Opus\)/);
    assert.match(sys("anthropic", "claude-fable-5-2"), /Finishing \(Claude Fable\)/);
    assert.match(sys("openai", "gpt-6.2-sol"), /Working style \(OpenAI reasoning models\)/);
    const small = sys("oss", "gpt-oss:20b");
    assert.match(small, /Working style \(open models\)/);
    assert.match(small, /Execute at most 1 actions/);
    assert.doesNotMatch(small, /\{MAX_EXECUTES\}/);
    const profiles = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map((m) => promptProfile("anthropic", m).hash));
    assert.equal(profiles.size, 3);
  });
});
