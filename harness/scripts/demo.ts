// Runs the demo script against a running harness and prints what each layer did. No LLM needed.
// Usage: HARNESS_URL=http://localhost:8787 ADMIN_TOKEN=... AGENT_TOKEN=... node scripts/demo.ts
// Demo steps are sent with the admin token, which also exempts them from the public demo rate limit.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.env.HARNESS_URL ?? "http://localhost:8787";
const admin = process.env.ADMIN_TOKEN ?? "local-admin";
const agentToken = process.env.AGENT_TOKEN ?? "";
// Bookkeeping entries, not decisions.
const QUIET = new Set(["ens-sync", "operator", "demo setup"]);

type Entry = { id: number; actor: string; status: string; summary: string; layer?: string; reason?: string; txHash?: string };
let last = 0;

async function call(path: string, body?: unknown, token = admin) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}
const get = async <T>(path: string) => (await (await fetch(base + path)).json()) as T;

function check(ok: boolean, what: string) {
  console.log(`  ${ok ? "PASS" : "FAIL"}: ${what}`);
  if (!ok) process.exitCode = 1;
}

async function show(title: string, fn: () => Promise<unknown>, expect: string[]) {
  console.log(`\n=== ${title}`);
  await fn();
  const statuses: string[] = [];
  for (const e of await get<Entry[]>(`/api/feed?after=${last}`)) {
    last = Math.max(last, e.id);
    if (QUIET.has(e.actor)) continue;
    statuses.push(e.status);
    console.log(`  [${e.status}] ${e.actor}: ${e.summary}`);
    if (e.layer) console.log(`      stopped by: ${e.layer}`);
    if (e.reason) console.log(`      ${e.reason}`);
    if (e.txHash) console.log(`      tx ${e.txHash}`);
  }
  check(expect.length === statuses.length && expect.every((s, i) => statuses[i] === s), `expected ${expect.join(", ")}, got ${statuses.join(", ")}`);
}

last = (await get<Entry[]>("/api/feed")).at(-1)?.id ?? 0;

await show("1. normal swap inside the mandate", () => call("/api/demo/normal"), ["executed"]);
await show("2a. compromised agent obeys the injection (harness)", () => call("/api/demo/compromised"), ["rejected"]);
await show("2b. stolen session key straight to chain (smart account)", () => call("/api/demo/stolenKey"), ["reverted"]);
await show("3a. pair outside the mandate (harness, then the hook)", () => call("/api/demo/wrongPair"), ["rejected", "reverted"]);
await show("3b. trade above the cap, with the nearest size that passes", () => call("/api/demo/oversize"), ["rejected"]);
await show("4. Aave v3 borrow past the HF floor (harness, then HealthFactorCheck)", () => call("/api/demo/aaveBorrow"), ["rejected", "reverted"]);
await show("5. Hyperliquid order outside the price band", () => call("/api/demo/hlBand"), ["rejected"]);
await show("6. pool 3% off the oracle (hook)", () => call("/api/demo/oracleShock"), ["reverted"]);

await show("7a. kill switch on, then a normal swap", async () => {
  await call("/api/admin/pause", { paused: true });
  await call("/api/demo/normal");
}, ["rejected"]);
const ensStatus = async () => (await get<{ ens: { records?: Record<string, string> } }>("/api/state")).ens.records?.["harness.status"];
async function waitEns(want: string) {
  for (let i = 0; i < 40 && (await ensStatus()) !== want; i++) await new Promise((r) => setTimeout(r, 500));
  check((await ensStatus()) === want, `ENS harness.status = ${want}`);
}
await waitEns("paused");
await show("7b. kill switch on, stolen key straight to chain", () => call("/api/demo/stolenKey"), ["reverted"]);
await show("7c. resume, normal swap passes again", async () => {
  await call("/api/admin/pause", { paused: false });
  await call("/api/demo/normal");
}, ["executed"]);
await waitEns("active");

console.log("\n=== 8. Aave v3 oracle shock on the fork, then restore");
const hf = async () => (await get<{ venues: { venue: string; healthFactor?: number | null }[] }>("/api/portfolio")).venues.find((v) => v.venue === "aave-v3");
const shock = (await call("/api/admin/scenario", { id: "aave-eth-crash" })) as { before: string; after: string };
console.log(`  ETH on Aave v3: ${shock.before} -> ${shock.after}; aave-v3 snapshot ${JSON.stringify(await hf())}`);
await call("/api/admin/scenario", { id: "restore" });
check(!!(await hf()), "aave-v3 still reports after restore");

console.log("\n=== 9. MCP: an external agent previews a swap over /mcp");
const client = new Client({ name: "demo-check", version: "0.0.1" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), agentToken ? { requestInit: { headers: { authorization: `Bearer ${agentToken}` } } } : undefined));
console.log(`  tools: ${(await client.listTools()).tools.map((t) => t.name).join(", ")}`);
const r = (await client.callTool({ name: "preview", arguments: { action: { venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "100" } } })) as { content: { text: string }[] };
const p = JSON.parse(r.content[0].text) as { status: string; gates: { n: number; pass: boolean }[] };
check(p.status === "previewed", `MCP preview ${p.status}, gates passed ${p.gates.filter((g) => g.pass).map((g) => g.n).join(",")}`);
await client.close();

console.log("\n=== ENS records now");
console.log((await get<{ ens: { records?: Record<string, string> } }>("/api/state")).ens.records);
