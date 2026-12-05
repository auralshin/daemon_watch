import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters } from "viem";

// A stand-in ENS RPC on another chain: the registry names RESOLVER; the fork's local resolver has no code here.
const REGISTRY = "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e";
const RESOLVER = "0x00000000000000000000000000000000000000bb";
const LOCAL = "0x00000000000000000000000000000000000000aa";
let hang = true;
const calledTo: string[] = [];
const rpc = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (hang) return;
    const { id, method, params } = JSON.parse(body);
    const to = String(params?.[0]?.to ?? "").toLowerCase();
    calledTo.push(to);
    const result = method !== "eth_call" ? "0x7a69"
      : to === REGISTRY ? encodeAbiParameters([{ type: "address" }], [RESOLVER])
      : to === RESOLVER ? encodeAbiParameters([{ type: "string" }], ["v"])
      : "0x";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
});
await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
after(() => rpc.close() && rpc.closeAllConnections());

const dir = mkdtempSync(join(tmpdir(), "harness-ens-"));
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const names = ["owner", "sessionKey", "poolManager", "registry", "hook", "router", "account", "usdc", "weth", "wbtc", "usdcFeed", "wethFeed", "wbtcFeed", "aaveV3Pool", "aaveV4Spoke"];
const deployment = {
  ...Object.fromEntries(names.map((k, i) => [k, addr(i + 1)])),
  chainId: 31337,
  startBlock: 1,
  ethPool: { currency0: addr(8), currency1: addr(9), fee: 500, tickSpacing: 10, hooks: addr(5) },
  localResolver: LOCAL,
};
writeFileSync(join(dir, "d.json"), JSON.stringify(deployment));
Object.assign(process.env, {
  DEPLOYMENT_FILE: join(dir, "d.json"),
  AGENT_SESSION_KEY: `0x${"11".repeat(32)}`,
  ANVIL_URL: "http://127.0.0.1:9",
  ENS_RPC_URL: `http://127.0.0.1:${(rpc.address() as { port: number }).port}`,
});
const { readRecords } = await import("./ens.ts");

describe("ENS mirror on another chain", () => {
  it("gives up on a hung ENS RPC within seconds", { timeout: 15_000 }, async () => {
    const t = Date.now();
    await assert.rejects(readRecords());
    assert.ok(Date.now() - t < 10_000, `${Date.now() - t} ms`);
  });
  it("asks the ENS registry for the resolver instead of using the fork's local one", async () => {
    hang = false;
    const records = await readRecords();
    assert.ok(Object.values(records).every((v) => v === "v"));
    assert.ok(calledTo.includes(REGISTRY));
    assert.ok(!calledTo.includes(LOCAL));
  });
});
