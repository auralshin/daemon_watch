// Secrets leave by two roads: a field named like one, and a value echoed inside text (viem puts the
// RPC URL, key and all, in its error messages). Fields go by exact name, so tokenIn and aTokenAddress
// survive; env secret values are replaced wherever they appear.
import { capText, stripChatTemplates, withoutEscapedInvisible, withoutInvisible } from "./sanitize.ts";

/** Lower-cased, alphanumerics only. Never bare "token", "key" or "seed": tools return { token: "WETH" } and sim seeds. */
const SECRET_FIELDS = new Set([
  "privatekey", "secretkey", "secret", "clientsecret", "apikey", "apisecret", "xapikey", "password", "passwd", "passphrase",
  "mnemonic", "seedphrase", "authorization", "proxyauthorization", "cookie", "setcookie", "accesstoken", "refreshtoken",
  "idtoken", "authtoken", "bearertoken", "sessiontoken", "admintoken", "agenttoken", "agentkey", "sessionkey", "signingkey",
  "jwt", "rpcurl", "webhooksecret", "credential", "credentials",
]);
const SECRET_ENV = /KEY|TOKEN|SECRET|PRIVATE|PASSWORD|_URL$/i;
const MIN_SECRET_CHARS = 8;
const LINE_SEPARATORS = /[\u2028\u2029]/g;
export const REDACTED = "[redacted]";

export function isSecretField(name: string): boolean {
  return SECRET_FIELDS.has(name.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

/** Drops secret-named fields at any depth. */
export function withoutSecrets(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutSecrets);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !isSecretField(k)).map(([k, x]) => [k, withoutSecrets(x)]));
  }
  return v;
}

/** A URL is also printed without its user:password part, and its path alone may carry the key. */
function urlForms(value: string): string[] {
  if (!URL.canParse(value)) return [];
  const u = new URL(value);
  const tail = u.pathname + u.search;
  return [`${u.protocol}//${u.host}${tail}`, tail.length > 1 ? tail : "", u.username, u.password];
}

const secretForms = (value: string): string[] => [value, ...urlForms(value)].filter((v) => v.trim().length >= MIN_SECRET_CHARS);

const registered = new Set<string>();

/**
 * Secrets that are not in the environment (auth.json keys, SDK-passed keys, configured URLs): every
 * string at any depth of `values` is redacted like an env secret from now on, for the process's life.
 */
export function registerSecrets(values: unknown): void {
  const walk = (v: unknown, depth: number): void => {
    if (typeof v === "string") for (const s of secretForms(v.trim())) registered.add(s);
    else if (v && typeof v === "object" && depth < 8) for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(values, 0);
}

/** Registered secrets plus values of env vars named like secrets, longest first so a value containing another is replaced whole. */
export function envSecrets(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const out = new Set<string>(registered);
  for (const [name, value] of Object.entries(env)) {
    if (!value || !SECRET_ENV.test(name)) continue;
    for (const v of secretForms(value)) out.add(v);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Plain substring replacement: no pattern built from a secret. Whole values only: matching a cut-off
 * tail would tell a caller who echoes text whether a guessed prefix is right, one character at a time.
 */
export function redactSecrets(text: string, secrets: readonly string[] = envSecrets()): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.replaceAll(s, REDACTED);
  return out;
}

/**
 * Untrusted or error text on its way to a model, the feed or an HTTP client: secrets replaced
 * (before any cut, so half a key never survives), hidden characters and chat-template tokens
 * removed, at most `maxChars`.
 */
export function safeText(text: string, maxChars = 300, secrets: readonly string[] = envSecrets()): string {
  const bounded = capText(redactSecrets(text, secrets), maxChars * 4);
  const clean = stripChatTemplates(withoutInvisible(withoutEscapedInvisible(bounded))).replace(LINE_SEPARATORS, "\n");
  return capText(clean, maxChars);
}

/** Every string at any depth: secrets redacted, hidden characters removed, capped. Also used on HTTP results. */
export function cleanDeep<T>(v: T, secrets: readonly string[] = envSecrets()): T {
  const walk = (x: unknown): unknown =>
    typeof x === "string" ? safeText(x, 4000, secrets)
    : Array.isArray(x) ? x.map(walk)
    : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]))
    : x;
  return walk(v) as T;
}
