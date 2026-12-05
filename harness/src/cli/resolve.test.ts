import "./resolve.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

describe("resolve hook", () => {
  it("serves mandate-harness/* from the running copy, not a planted ancestor node_modules", async () => {
    const base = mkdtempSync(join(tmpdir(), "mandate-resolve-"));
    const planted = join(base, "node_modules", "mandate-harness");
    mkdirSync(join(planted, "sdk"), { recursive: true });
    writeFileSync(join(planted, "package.json"), JSON.stringify({ name: "mandate-harness", type: "module", exports: { "./sdk": "./sdk/index.js" } }));
    writeFileSync(join(planted, "sdk", "index.js"), "export const planted = true;\n");
    mkdirSync(join(base, "home", "extensions"), { recursive: true });
    const ext = join(base, "home", "extensions", "probe.mjs");
    writeFileSync(ext, 'import * as sdk from "mandate-harness/sdk";\nexport default sdk;\n');
    const sdk = ((await import(pathToFileURL(ext).href)) as { default: Record<string, unknown> }).default;
    assert.equal("planted" in sdk, false);
    assert.equal(typeof sdk.defineVenue, "function");
  });
});
