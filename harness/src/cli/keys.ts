// login / logout / keys: model keys and venue secrets in auth.json (0600). Values are read masked, never echoed,
// and listed only as a masked prefix and suffix.
import { VENUE_ID } from "../core/types.ts";
import { DEFAULT_MODEL, PROVIDERS, mask, readAuth, readConfig, resolveProvider, writeAuth, writeConfig, type Paths, type ProviderName } from "../host/home.ts";
import type { InitIo } from "./init.ts";

const EVM_NAMES = ["sessionKey", "ownerKey", "mainnetRpcUrl"] as const;
const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function providerArg(v: string | undefined): ProviderName {
  if (!v || !(PROVIDERS as readonly string[]).includes(v)) throw new Error(`name a provider: ${PROVIDERS.join(", ")}`);
  return v as ProviderName;
}

export async function login(p: Paths, provider: ProviderName, o: { apiKey?: string; baseUrl?: string; model?: string; io: InitIo; env?: NodeJS.ProcessEnv }): Promise<string[]> {
  const auth = readAuth(p);
  const entry = { ...auth.providers[provider] };
  const out: string[] = [];
  if (provider === "oss") {
    entry.baseUrl = o.baseUrl ?? ((await o.io.ask("OpenAI-compatible base URL, e.g. http://localhost:11434/v1", entry.baseUrl)) || undefined);
    if (!entry.baseUrl) throw new Error("oss needs a base URL");
  } else if (o.baseUrl) entry.baseUrl = o.baseUrl;
  const key = o.apiKey ?? (await o.io.secret(`${provider} API key${provider === "oss" ? " (Enter if none)" : ""}: `));
  if (key) entry.apiKey = key;
  else if (provider !== "oss") throw new Error("no key entered; nothing saved");
  writeAuth(p, { ...auth, providers: { ...auth.providers, [provider]: entry } });
  out.push(`saved ${provider} credentials to ${p.auth} (0600)`);

  // The first provider with a key becomes the default, so `mandate` works right after login.
  const config = readConfig(p);
  const env = o.env ?? process.env;
  const current = resolveProvider(config.provider, readAuth(p), env);
  const usable = config.provider === "oss" ? current.baseUrl : current.apiKey;
  const model = o.model ?? DEFAULT_MODEL[provider];
  if (config.provider !== provider && !usable && model) {
    writeConfig(p, { ...config, provider, model });
    out.push(`default model is now ${provider}/${model}`);
  } else if (config.provider === provider && o.model) {
    writeConfig(p, { ...config, model: o.model });
    out.push(`default model is now ${provider}/${o.model}`);
  }
  return out;
}

export function logout(p: Paths, provider: ProviderName): string {
  const auth = readAuth(p);
  if (!auth.providers[provider]) return `no saved ${provider} credentials`;
  const providers = { ...auth.providers };
  delete providers[provider];
  writeAuth(p, { ...auth, providers });
  return `removed ${provider} credentials from ${p.auth}`;
}

/** keys set <venue|evm> <name>: venue secrets are what a plugin reads with ctx.secrets.get(name). */
export async function keysSet(p: Paths, ns: string | undefined, name: string | undefined, io: InitIo): Promise<string> {
  if (!ns || !name) throw new Error("usage: mandate keys set <venue|evm> <name>, e.g. mandate keys set hyperliquid agentKey");
  const auth = readAuth(p);
  if (ns === "evm") {
    if (!(EVM_NAMES as readonly string[]).includes(name)) throw new Error(`evm keys are ${EVM_NAMES.join(", ")}`);
  } else {
    if (!VENUE_ID.test(ns)) throw new Error(`"${ns}" is not a venue id`);
    if (!SECRET_NAME.test(name)) throw new Error("a secret name is letters, digits and _ , starting with a letter");
  }
  const value = await io.secret(`${ns}.${name}: `);
  if (!value) throw new Error("no value entered; nothing saved");
  if (ns === "evm") writeAuth(p, { ...auth, evm: { ...auth.evm, [name]: value } });
  else writeAuth(p, { ...auth, venues: { ...auth.venues, [ns]: { ...auth.venues[ns], [name]: value } } });
  return `saved ${ns}.${name} to ${p.auth} (0600)`;
}

/** Rows of [scope, name, masked value, source]; environment keys are listed by name only. */
export function keysList(p: Paths, env: NodeJS.ProcessEnv = process.env): string[][] {
  const auth = readAuth(p);
  const rows: string[][] = [];
  for (const provider of PROVIDERS) {
    const r = resolveProvider(provider, auth, env);
    if (r.apiKey) rows.push([provider, "apiKey", mask(r.apiKey.value), r.apiKey.source]);
    if (r.baseUrl) rows.push([provider, "baseUrl", URL.canParse(r.baseUrl.value) ? new URL(r.baseUrl.value).host : "(set)", r.baseUrl.source]);
  }
  for (const [venue, secrets] of Object.entries(auth.venues)) for (const [name, v] of Object.entries(secrets)) rows.push([venue, name, mask(v), "auth.json"]);
  for (const [name, v] of Object.entries(auth.evm)) if (v) rows.push(["evm", name, mask(v), "auth.json"]);
  return rows;
}
