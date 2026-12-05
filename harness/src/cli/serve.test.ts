import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthSchema, ConfigSchema, paths } from "../host/home.ts";
import { serverEnv } from "./serve.ts";

const p = paths(join(mkdtempSync(join(tmpdir(), "mandate-serve-")), "home"));
const auth = AuthSchema.parse({});

describe("serverEnv", () => {
  it("passes the home, environment, venues, network and execution settings to the server", () => {
    const deployment = join(mkdtempSync(join(tmpdir(), "mandate-dep-")), "d.json");
    writeFileSync(deployment, JSON.stringify({ chainId: 11155111 }));
    const c = ConfigSchema.parse({ env: "live", allowMainnet: true, enabled: ["hyperliquid", "aave-v3"], venues: { hyperliquid: { network: "mainnet" } }, evm: { rpcUrl: "http://127.0.0.1:9/", deployment, executeVia: "direct" } });
    const e = serverEnv(p, c, auth, {}, {});
    assert.deepEqual(
      [e.MANDATE_HOME, e.MANDATE_ENV, e.ENABLED_VENUES, e.ALLOW_MAINNET, e.EXECUTE_VIA, e.CHAIN_ID, e.HL_MODE, e.HL_NETWORK, e.HOST],
      [p.home, "live", "hyperliquid,aave-v3", "true", "direct", "11155111", "live", "mainnet", "127.0.0.1"],
    );
  });

  it("binds loopback unless --host says otherwise, and keeps Hyperliquid paper outside live", () => {
    const e = serverEnv(p, ConfigSchema.parse({ enabled: [] }), auth, { host: "0.0.0.0", port: "9000" }, {});
    assert.deepEqual([e.HOST, e.PORT, e.MANDATE_ENV, e.ENABLED_VENUES, e.HL_MODE, e.HL_NETWORK], ["0.0.0.0", "9000", "paper", "", "paper", "mainnet"]);
  });
});
