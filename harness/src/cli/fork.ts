// mandate fork up: an anvil fork of Ethereum mainnet on 127.0.0.1, then the guard contracts via scripts/fork-setup.ts.
// Needs Foundry (anvil, forge), an archive RPC, and a repo checkout (contracts/ is not in the npm package).
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAuth, readConfig, writeConfig, type Paths } from "../host/home.ts";
import { ANVIL_SESSION_KEY, EVM_BUILTINS } from "../host/host.ts";

/** anvil's public test key #0: the fork's owner. It only ever signs on the local fork. */
const ANVIL_OWNER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const FORK_BLOCK = "26516394";
const PORT = 8545;

const repo = (rel: string) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const has = (bin: string) => {
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

async function chainId(url: string): Promise<number | undefined> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }), signal: AbortSignal.timeout(2_000) });
    return Number(((await res.json()) as { result?: string }).result);
  } catch {
    return undefined;
  }
}

export async function forkUp(p: Paths, o: { rpcUrl?: string; log: (s: string) => void; env?: NodeJS.ProcessEnv }): Promise<void> {
  const env = o.env ?? process.env;
  const setup = repo("scripts/fork-setup.ts");
  if (!existsSync(setup) || !existsSync(repo("../contracts"))) throw new Error("fork up needs a checkout of the repository (scripts/ and contracts/ are not in the npm package)");
  for (const bin of ["anvil", "forge"]) if (!has(bin)) throw new Error(`${bin} not found; install Foundry: https://getfoundry.sh`);
  const auth = readAuth(p);
  const anvilUrl = `http://127.0.0.1:${PORT}`;

  const running = await chainId(anvilUrl);
  if (running !== undefined && running !== 31337) throw new Error(`port ${PORT} serves chain ${running}, not a 31337 fork`);
  if (running === undefined) {
    const mainnet = o.rpcUrl ?? auth.evm.mainnetRpcUrl ?? env.MAINNET_RPC_URL;
    if (!mainnet) throw new Error("an archive mainnet RPC is needed: --rpc-url, mandate keys set evm mainnetRpcUrl, or MAINNET_RPC_URL");
    mkdirSync(p.data, { recursive: true });
    const log = openSync(join(p.data, "anvil.log"), "a");
    const child = spawn("anvil", ["--fork-url", mainnet, "--fork-block-number", env.FORK_BLOCK ?? FORK_BLOCK, "--chain-id", "31337", "--host", "127.0.0.1", "--port", String(PORT), "--silent"], { detached: true, stdio: ["ignore", log, log] });
    child.unref();
    writeFileSync(join(p.data, "anvil.pid"), `${child.pid}\n`);
    o.log(`started anvil (pid ${child.pid}), log ${join(p.data, "anvil.log")}`);
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      await new Promise((r) => setTimeout(r, 1_000));
      ready = (await chainId(anvilUrl)) === 31337;
    }
    if (!ready) throw new Error(`anvil did not answer on ${anvilUrl} within 60 s; see ${join(p.data, "anvil.log")}`);
  } else o.log(`reusing the fork already on ${anvilUrl}`);

  const deployment = join(p.data, "deployments", "31337.json");
  mkdirSync(join(p.data, "deployments"), { recursive: true });
  const sessionKey = auth.evm.sessionKey ?? ANVIL_SESSION_KEY;
  await new Promise<void>((res, rej) => {
    const child = spawn(process.execPath, [setup], {
      stdio: ["ignore", "inherit", "inherit"],
      env: { PATH: env.PATH, HOME: env.HOME, ANVIL_URL: anvilUrl, OWNER_PRIVATE_KEY: auth.evm.ownerKey ?? ANVIL_OWNER_KEY, AGENT_SESSION_KEY: sessionKey, DEPLOYMENT_OUT: deployment },
    });
    child.on("error", rej);
    child.on("exit", (code) => (code === 0 ? res() : rej(new Error(`fork-setup exited with code ${code}`))));
  });

  const c = readConfig(p);
  writeConfig(p, { ...c, env: "fork", evm: { rpcUrl: anvilUrl, deployment, executeVia: c.evm?.executeVia ?? "agent-account" }, enabled: [...new Set([...c.enabled, ...EVM_BUILTINS])] });
  o.log(`fork ready: config.json now uses env "fork" with ${EVM_BUILTINS.join(", ")} enabled; stop anvil with: kill $(cat ${join(p.data, "anvil.pid")})`);
}
