import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanDeep, envSecrets, redactSecrets, registerSecrets, safeText } from "./secrets.ts";
import { toolResultText } from "./markers.ts";

describe("registerSecrets", () => {
  it("redacts auth.json and SDK keys on every default path, like env secrets", () => {
    const venueKey = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    const apiKey = "sk-ant-runtime-registered-1234";
    registerSecrets({ providers: { anthropic: { apiKey } }, venues: { hyperliquid: { agentKey: venueKey } }, evm: {} });
    const text = `connector failed with key ${venueKey} and ${apiKey}`;
    assert.equal(redactSecrets(text), "connector failed with key [redacted] and [redacted]");
    assert.equal(safeText(text), "connector failed with key [redacted] and [redacted]");
    assert.equal(toolResultText({ error: text }), '{"error":"connector failed with key [redacted] and [redacted]"}');
    assert.deepEqual(cleanDeep({ detail: [text] }), { detail: ["connector failed with key [redacted] and [redacted]"] });
    assert.ok(envSecrets({}).includes(apiKey), "explicit env lists still carry registered values");
  });
  it("redacts a registered URL printed without its credentials, and its key path alone", () => {
    registerSecrets(["https://rpcuser:rpcpass9876@node.example/v3/feedc0ffee1234"]);
    assert.equal(redactSecrets("URL: https://node.example/v3/feedc0ffee1234 failed"), "URL: [redacted] failed");
    assert.equal(redactSecrets("path /v3/feedc0ffee1234 and rpcpass9876"), "path [redacted] and [redacted]");
  });
  it("never registers short, empty, blank or non-string values", () => {
    registerSecrets(["", "short", "       ", "\n\t        \n", 12345678901, null, undefined, { k: "tiny" }]);
    const text = "short words       spaced\n\t        \n 12345678901 tiny";
    assert.equal(redactSecrets(text), text);
    assert.ok(!envSecrets({}).some((s) => s.trim().length < 8));
  });
  it("redacts a longer secret whole when a shorter one is its prefix", () => {
    registerSecrets(["prefix-secret-abc", "prefix-secret-abc-and-more"]);
    assert.equal(redactSecrets("x prefix-secret-abc-and-more y"), "x [redacted] y");
  });
});
