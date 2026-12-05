import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SLASH, routeSlash } from "./slash.ts";

describe("routeSlash", () => {
  it("leaves plain messages to the agent", () => {
    assert.equal(routeSlash("buy a little ETH"), undefined);
    assert.equal(routeSlash("  what is /portfolio?"), undefined);
  });

  it("routes every command with its arguments", () => {
    for (const name of Object.keys(SLASH)) assert.deepEqual(routeSlash(`/${name}`), { name, args: [] });
    assert.deepEqual(routeSlash("/model anthropic/claude-opus-5-5"), { name: "model", args: ["anthropic/claude-opus-5-5"] });
    assert.deepEqual(routeSlash("  /approvals  ab12cd34ef56   approve "), { name: "approvals", args: ["ab12cd34ef56", "approve"] });
    assert.deepEqual(routeSlash("/BACKTEST momentum ETH 30"), { name: "backtest", args: ["momentum", "ETH", "30"] });
  });

  it("takes a unique prefix and the usual ways out", () => {
    assert.deepEqual(routeSlash("/pos"), { name: "positions", args: [] });
    assert.deepEqual(routeSlash("/k"), { name: "kill", args: [] });
    assert.deepEqual(routeSlash("/exit"), { name: "quit", args: [] });
    assert.deepEqual(routeSlash("/q"), { name: "quit", args: [] });
    assert.deepEqual(routeSlash("/"), { name: "help", args: [] });
  });

  it("names the candidates for an ambiguous prefix and rejects unknown commands", () => {
    assert.deepEqual(routeSlash("/p"), { error: "/p could be /portfolio or /positions" });
    assert.deepEqual(routeSlash("/teleport"), { error: "unknown command /teleport; /help lists them" });
    assert.ok("error" in routeSlash("/constructor")!);
  });
});
