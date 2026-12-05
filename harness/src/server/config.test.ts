import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { loadMandate, mandateSigPath, signMandate } from "../core/mandate.ts";

const boot = (env: Record<string, string>) =>
  spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(new URL("./config.ts", import.meta.url).href)})`], {
    env: { PATH: process.env.PATH, AGENT_SESSION_KEY: `0x${"11".repeat(32)}`, ...env },
    encoding: "utf8",
  });

describe("config", () => {
  it("names a stale deployment file and says how to rebuild it", () => {
    const file = join(mkdtempSync(join(tmpdir(), "harness-config-")), "31337.json");
    writeFileSync(file, JSON.stringify({ chainId: 31337 }));
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(new URL("./config.ts", import.meta.url).href)})`], {
      env: { PATH: process.env.PATH, DEPLOYMENT_FILE: file, AGENT_SESSION_KEY: `0x${"11".repeat(32)}` },
      encoding: "utf8",
    });
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes(file), r.stderr);
    assert.match(r.stderr, /npm run fork-setup/);
  });

  it("refuses a signed mandate older than the version this server's state dir accepted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-config-"));
    const owner = privateKeyToAccount(`0x${"42".repeat(32)}`);
    const file = join(dir, "mandate.json");
    const signAt = async (version: number) => {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(new URL("../../mandate.json", import.meta.url), "utf8")), version }));
      const { mandate, hash } = loadMandate(file);
      writeFileSync(mandateSigPath(file), JSON.stringify(await signMandate({ mandateHash: hash, mandate, chainId: 31337, account: owner.address, registry: owner.address, owner })));
    };
    const env = { MANDATE_ENV: "paper", MANDATE_FILE: file, DATA_DIR: join(dir, "data"), MANDATE_OWNER: owner.address, REQUIRE_SIGNED_MANDATE: "true" };
    await signAt(3);
    assert.equal(boot(env).status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "data", "state", "paper-none-serve", "mandate-version.json"), "utf8")), { version: 3 });
    await signAt(2);
    const r = boot(env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /version 2 is older than version 3/);
  });

  it("on a chain, refuses a signature made for another registry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-config-"));
    const owner = privateKeyToAccount(`0x${"42".repeat(32)}`);
    const dep = JSON.parse(readFileSync(new URL("../../deployments/31337.json", import.meta.url), "utf8")) as { account: `0x${string}` };
    const file = join(dir, "mandate.json");
    writeFileSync(file, readFileSync(new URL("../../mandate.json", import.meta.url)));
    const { mandate, hash } = loadMandate(file);
    writeFileSync(mandateSigPath(file), JSON.stringify(await signMandate({ mandateHash: hash, mandate, chainId: 31337, account: dep.account, registry: owner.address, owner })));
    const r = boot({ MANDATE_ENV: "fork", MANDATE_FILE: file, MANDATE_OWNER: owner.address, REQUIRE_SIGNED_MANDATE: "true" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /signed for registry/);
  });
});
