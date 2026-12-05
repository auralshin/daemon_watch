// Command line parsing. Unknown flags and commands are errors, so a typo never starts a trading session.
import { parseArgs } from "node:util";
import { PROVIDERS, type ProviderName } from "../host/home.ts";

export const COMMANDS = ["init", "login", "logout", "keys", "venue", "install", "uninstall", "list", "doctor", "fork", "backtest", "serve", "watch", "notify", "sign", "eval", "mcp", "rpc", "help", "version"] as const;
export type Command = (typeof COMMANDS)[number] | "tui" | "print";

const OPTIONS = {
  print: { type: "string", short: "p" },
  mode: { type: "string" },
  provider: { type: "string" },
  model: { type: "string" },
  "api-key": { type: "string" },
  "base-url": { type: "string" },
  yes: { type: "boolean", short: "y" },
  kind: { type: "string" },
  strategy: { type: "string" },
  market: { type: "string" },
  days: { type: "string" },
  scenario: { type: "string" },
  interval: { type: "string" },
  seed: { type: "string" },
  cash: { type: "string" },
  synthetic: { type: "boolean" },
  port: { type: "string" },
  host: { type: "string" },
  "rpc-url": { type: "string" },
  "public-url": { type: "string" },
  models: { type: "string" },
  "hl-days": { type: "string" },
  "chain-id": { type: "string" },
  account: { type: "string" },
  registry: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

export type Flags = {
  print?: string;
  mode: "text" | "json";
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  yes: boolean;
  kind?: string;
  strategy?: string;
  market?: string;
  days?: string;
  scenario?: string;
  interval?: string;
  seed?: string;
  cash?: string;
  synthetic: boolean;
  port?: string;
  host?: string;
  rpcUrl?: string;
  publicUrl?: string;
  models?: string;
  hlDays?: string;
  chainId?: string;
  account?: string;
  registry?: string;
};
export type Parsed = { command: Command; args: string[]; flags: Flags };

export function parseCli(argv: readonly string[]): Parsed {
  let v;
  try {
    v = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    throw new Error((e as Error).message.replace(/\. To specify a positional argument.*$/s, ""));
  }
  const o = v.values;
  const mode = o.mode ?? "text";
  if (mode !== "text" && mode !== "json") throw new Error(`--mode must be text or json, not "${mode}"`);
  const flags: Flags = {
    print: o.print, mode, provider: o.provider, model: o.model, apiKey: o["api-key"], baseUrl: o["base-url"], yes: !!o.yes, kind: o.kind,
    strategy: o.strategy, market: o.market, days: o.days, scenario: o.scenario, interval: o.interval, seed: o.seed, cash: o.cash,
    synthetic: !!o.synthetic, port: o.port, host: o.host, rpcUrl: o["rpc-url"], publicUrl: o["public-url"], models: o.models, hlDays: o["hl-days"],
    chainId: o["chain-id"], account: o.account, registry: o.registry,
  };
  const [first, ...rest] = v.positionals;
  if (o.version) return { command: "version", args: [], flags };
  if (o.help) return { command: "help", args: first ? [first] : [], flags };
  if (o.print !== undefined) {
    if (first !== undefined) throw new Error(`-p takes one quoted task; unexpected "${first}"`);
    if (!o.print.trim()) throw new Error("-p needs a task, e.g. mandate -p \"show my portfolio\"");
    return { command: "print", args: [], flags };
  }
  if (o.mode !== undefined) throw new Error("--mode applies to -p/--print only");
  if (first === undefined) return { command: "tui", args: [], flags };
  if (!(COMMANDS as readonly string[]).includes(first)) throw new Error(`unknown command "${first}"; run mandate help`);
  return { command: first as Command, args: rest, flags };
}

/** --models anthropic:claude-opus-5-5,oss:qwen3-32b → one entry per provider:model pair. */
export function parseModels(spec: string | undefined): { provider: ProviderName; model: string }[] {
  if (!spec) throw new Error("--models takes provider:model pairs, e.g. --models anthropic:claude-opus-5-5,oss:qwen3-32b");
  return spec.split(",").map((pair) => {
    const i = pair.indexOf(":");
    const [provider, model] = [pair.slice(0, i).trim(), pair.slice(i + 1).trim()];
    if (i < 1 || !model || !(PROVIDERS as readonly string[]).includes(provider)) throw new Error(`"${pair}" is not provider:model with a provider of ${PROVIDERS.join(", ")}`);
    return { provider: provider as ProviderName, model };
  });
}

export const USAGE = `mandate: a trading agent that can never act outside the mandate you signed

usage
  mandate                          interactive session
  mandate -p "<task>" [--mode text|json]
                                   one task; final answer on stdout, JSONL events with --mode json
  mandate init [--yes]             create ~/.mandate (paper mode, conservative mandate)
  mandate login <anthropic|openai|oss> [--base-url URL]
  mandate logout <provider>
  mandate keys set <venue|evm> <name>   store a venue secret (masked input)
  mandate keys list
  mandate venue list | new <id> --kind spot|lending|perp | enable <id> | disable <id>
  mandate install npm:<pkg> | git:<url> | <path>
  mandate uninstall <name>
  mandate list                     installed extensions and packages
  mandate doctor                   check config, keys, mandate, venues, RPC and model
  mandate fork up [--rpc-url URL]  start an anvil mainnet fork and deploy the guard contracts
  mandate backtest [--strategy id] [--market ETH] [--days 90] [--scenario id] [--interval 1h] [--synthetic]
  mandate serve [--port 8787] [--host 127.0.0.1]
                                   web terminal, REST and /mcp; loopback unless --host exposes it
  mandate watch [--port] [--host]  serve with watch mode on: triggers in code, the agent only when one fires
  mandate notify add webhook <url> | telegram <chat id> | slack [--public-url URL]
  mandate notify list | test       out-of-band notices; --public-url adds signed approve/reject links
  mandate sign [--chain-id N --account 0x… --registry 0x…]
                                   sign mandate.json with the owner key (mandate.sig.json)
  mandate eval --models provider:model,... [--seed s] [--hl-days 14]
                                   replay market windows with injected research against models
  mandate mcp                      MCP over stdio
  mandate rpc                      JSON lines over stdin/stdout

options
  --provider, --model, --api-key, --base-url   override config and auth.json for this run
  -h, --help    -v, --version

home: ~/.mandate, or MANDATE_HOME`;
