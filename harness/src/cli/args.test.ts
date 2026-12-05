import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseCli, parseModels } from "./args.ts";

describe("parseCli", () => {
  it("starts the interactive session with no arguments", () => {
    assert.equal(parseCli([]).command, "tui");
  });

  it("takes -p and --print with a mode", () => {
    const a = parseCli(["-p", "show my portfolio"]);
    assert.equal(a.command, "print");
    assert.equal(a.flags.print, "show my portfolio");
    assert.equal(a.flags.mode, "text");
    const b = parseCli(["--print", "rebalance", "--mode", "json", "--model", "m1", "--provider", "oss"]);
    assert.deepEqual([b.command, b.flags.mode, b.flags.model, b.flags.provider], ["print", "json", "m1", "oss"]);
  });

  it("routes commands with their positionals and flags", () => {
    const v = parseCli(["venue", "new", "my-dex", "--kind", "spot"]);
    assert.deepEqual([v.command, v.args, v.flags.kind], ["venue", ["new", "my-dex"], "spot"]);
    const b = parseCli(["backtest", "--strategy", "momentum", "--days", "30", "--scenario", "flash-crash", "--synthetic"]);
    assert.deepEqual([b.flags.strategy, b.flags.days, b.flags.scenario, b.flags.synthetic], ["momentum", "30", "flash-crash", true]);
    assert.equal(parseCli(["init", "-y"]).flags.yes, true);
    assert.equal(parseCli(["login", "oss", "--base-url", "http://localhost:11434/v1"]).flags.baseUrl, "http://localhost:11434/v1");
  });

  it("answers help and version before anything else", () => {
    assert.equal(parseCli(["--version"]).command, "version");
    const h = parseCli(["venue", "--help"]);
    assert.deepEqual([h.command, h.args], ["help", ["venue"]]);
  });

  it("rejects typos, unknown flags, bad modes and stray words", () => {
    assert.throws(() => parseCli(["sevre"]), /unknown command "sevre"/);
    assert.throws(() => parseCli(["--yolo"]), /yolo/);
    assert.throws(() => parseCli(["-p", "x", "--mode", "xml"]), /--mode must be text or json/);
    assert.throws(() => parseCli(["-p", "buy", "eth"]), /one quoted task/);
    assert.throws(() => parseCli(["-p", "  "]), /needs a task/);
    assert.throws(() => parseCli(["--mode", "json"]), /applies to -p/);
  });
});

describe("parseModels", () => {
  it("splits provider:model pairs and keeps colons inside the model id", () => {
    assert.deepEqual(parseModels("anthropic:claude-opus-5-5, oss:meta/llama:70b"), [{ provider: "anthropic", model: "claude-opus-5-5" }, { provider: "oss", model: "meta/llama:70b" }]);
    assert.throws(() => parseModels("gpt-6"), /provider:model/);
    assert.throws(() => parseModels("acme:x"), /provider:model/);
    assert.throws(() => parseModels(undefined), /--models takes/);
  });

  it("routes the new commands and their flags", () => {
    const s = parseCli(["serve", "--host", "0.0.0.0", "--port", "9000"]);
    assert.deepEqual([s.command, s.flags.host, s.flags.port], ["serve", "0.0.0.0", "9000"]);
    const n = parseCli(["notify", "add", "webhook", "https://example.test/h", "--public-url", "https://me.example"]);
    assert.deepEqual([n.command, n.args, n.flags.publicUrl], ["notify", ["add", "webhook", "https://example.test/h"], "https://me.example"]);
    assert.deepEqual(parseCli(["sign", "--chain-id", "1", "--account", "0x1"]).flags.chainId, "1");
    assert.equal(parseCli(["sign", "--registry", "0x2"]).flags.registry, "0x2");
    assert.equal(parseCli(["eval", "--models", "oss:m", "--hl-days", "7"]).flags.hlDays, "7");
    assert.equal(parseCli(["watch"]).command, "watch");
  });
});
