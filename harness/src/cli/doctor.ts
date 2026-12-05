// mandate doctor: config, keys, mandate (valid, hash, expiry), venues start, RPC and model reachable.
// Network checks send each key only to its own provider and print status codes, never values.
import { existsSync, statSync } from "node:fs";
import { loadMandate, isExpired } from "../core/mandate.ts";
import { envSecrets, safeText } from "../security/secrets.ts";
import { createHost, loadSet } from "../host/host.ts";
import { authModeWarning, readAuth, readConfig, resolveProvider, type Auth, type Paths } from "../host/home.ts";

export type Check = { status: "ok" | "warn" | "fail"; name: string; detail: string };
type Fetch = typeof fetch;
const DAY = 86_400_000;

const authValues = (a: Auth) => [
  ...Object.values(a.providers).flatMap((x) => [x?.apiKey, x?.baseUrl]),
  ...Object.values(a.venues).flatMap((v) => Object.values(v)),
  ...Object.values(a.evm),
].filter((v): v is string => typeof v === "string" && v.length >= 8);

async function probe(f: Fetch, url: string, init: RequestInit = {}): Promise<number> {
  const res = await f(url, { ...init, signal: AbortSignal.timeout(5_000) });
  await res.body?.cancel();
  return res.status;
}

export async function doctor(p: Paths, o: { env?: NodeJS.ProcessEnv; fetch?: Fetch } = {}): Promise<Check[]> {
  const env = o.env ?? process.env;
  const f = o.fetch ?? fetch;
  const out: Check[] = [];
  const add = (status: Check["status"], name: string, detail: string) => out.push({ status, name, detail });
  let secrets = envSecrets(env);
  const clean = (e: unknown) => safeText(e instanceof Error ? e.message : String(e), 200, secrets);

  if (!existsSync(p.config)) {
    add("fail", "home", `${p.config} not found; run mandate init`);
    return out;
  }
  let config, auth;
  try {
    config = readConfig(p);
    auth = readAuth(p);
    secrets = [...authValues(auth), ...secrets].sort((a, b) => b.length - a.length);
    add("ok", "config", `${p.config}: ${config.env}, ${config.provider}/${config.model || "(no model)"}, venues ${config.enabled.join(", ") || "none"}`);
  } catch (e) {
    add("fail", "config", clean(e));
    return out;
  }
  if (existsSync(p.auth)) {
    const mode = statSync(p.auth).mode & 0o777;
    add(mode & 0o077 ? "warn" : "ok", "auth.json", mode & 0o077 ? `mode ${mode.toString(8)}; run chmod 600 ${p.auth}` : "mode 600");
  } else add("warn", "auth.json", "missing; mandate login creates it");

  const keys = resolveProvider(config.provider, auth, env);
  const usable = config.provider === "oss" ? keys.baseUrl : keys.apiKey;
  add(usable ? "ok" : "fail", "model key", usable ? `${config.provider} ${config.provider === "oss" ? "base URL" : "API key"} from ${usable.source}` : `no ${config.provider} credentials; run mandate login ${config.provider}`);

  let loaded;
  try {
    loaded = await loadSet(p);
    add("ok", "plugins", `${loaded.set.venues.length} venues (${loaded.extensions.length} extension files)${loaded.set.strategies.length ? `, ${loaded.set.strategies.length} strategies` : ""}`);
  } catch (e) {
    add("fail", "plugins", `${clean(e)}; mandate list shows what is installed, mandate uninstall removes it`);
  }
  if (loaded) {
    try {
      const { mandate, hash } = loadMandate(p.mandate, loaded.set.limitsFor);
      const left = Date.parse(mandate.expires) - Date.now();
      add(isExpired(mandate) ? "fail" : left < 7 * DAY ? "warn" : "ok", "mandate", `${mandate.mandate_id} v${mandate.version}, hash ${hash}, expires ${mandate.expires}`);
      const host = await createHost({ paths: p, config, auth, env });
      add(host.venues.length ? "ok" : "warn", "venues", host.venues.length ? host.venues.map((v) => `${v.id} (${v.kind})`).join(", ") : "none enabled: mandate venue enable <id>");
      // The auth.json check above already covers its mode.
      for (const w of host.warnings) if (w !== authModeWarning(p)) add("warn", "venues", w);
      const noBlock = host.venues.filter((v) => !(Object.hasOwn(host.mandate.venues, v.id) && host.mandate.venues[v.id])).map((v) => v.id);
      if (noBlock.length) add("warn", "venues", `${noBlock.join(", ")} cannot act: no block in the mandate`);
    } catch (e) {
      add("fail", "mandate and venues", clean(e));
    }
  }

  if (config.evm && config.env !== "paper") {
    try {
      const status = await probe(f, config.evm.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      add(status === 200 ? "ok" : "fail", "EVM RPC", `${new URL(config.evm.rpcUrl).host} answered ${status}`);
    } catch (e) {
      add("fail", "EVM RPC", `${new URL(config.evm.rpcUrl).host} unreachable: ${clean(e)}`);
    }
  }
  if (config.enabled.includes("hyperliquid")) {
    const url = config.env === "live" ? "https://api.hyperliquid-testnet.xyz/info" : "https://api.hyperliquid.xyz/info";
    try {
      const status = await probe(f, url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "meta" }) });
      add(status === 200 ? "ok" : "fail", "Hyperliquid API", `${new URL(url).host} answered ${status}`);
    } catch (e) {
      add("fail", "Hyperliquid API", `${new URL(url).host} unreachable: ${clean(e)}`);
    }
  }

  if (usable) {
    const key = keys.apiKey?.value;
    const base = (keys.baseUrl?.value ?? (config.provider === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com/v1")).replace(/\/$/, "");
    const headers: Record<string, string> = config.provider === "anthropic" ? { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" } : key ? { authorization: `Bearer ${key}` } : {};
    try {
      const status = await probe(f, `${base}/models`, { headers });
      add(status === 200 ? "ok" : status === 401 || status === 403 ? "fail" : "warn", "model API", `${new URL(base).host} answered ${status}${status === 401 || status === 403 ? " (key rejected)" : ""}`);
    } catch (e) {
      add("fail", "model API", `${URL.canParse(base) ? new URL(base).host : "base URL"} unreachable: ${clean(e)}`);
    }
  }
  return out;
}
