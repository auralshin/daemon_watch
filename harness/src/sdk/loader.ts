// Host side of the plugin API: import extensions, validate them, and build the adapter registry. Each plugin gets
// only its own settings and secrets, and every adapter sits behind the kill switch and the risk-reducing clamp.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MAY_REDUCE, type AdapterRegistry } from "../core/pipeline.ts";
import { STANDARD_LIMITS, type LimitsFor } from "../core/mandate.ts";
import { KIND_TYPES, type Action, type Clock, type Env, type VenueAdapter, type VenueId, type VenueKind } from "../core/types.ts";
import type { Strategy } from "../sim/types.ts";
import { checkPlugin, isStrategy, isVenuePlugin } from "./define.ts";
import type { VenueContext, VenuePlugin } from "./types.ts";

export type PluginSet = { venues: readonly VenuePlugin[]; strategies: readonly Strategy[]; prompts: readonly string[]; limitsFor: LimitsFor };
type Entry = { from: string; value: unknown };

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object";
const MAX_PROMPT_CHARS = 4000;

function collect(entries: readonly Entry[]): PluginSet {
  const venues = new Map<VenueId, { p: VenuePlugin; from: string }>();
  const strategies = new Map<string, Strategy>();
  const prompts: string[] = [];
  const addVenue = (raw: unknown, from: string) => {
    // One read per field into a frozen copy: a getter or a later write cannot change the id that was checked.
    const v = isObj(raw) ? Object.freeze({ id: raw.id, kind: raw.kind, label: raw.label, settings: raw.settings, limits: raw.limits, create: typeof raw.create === "function" ? raw.create.bind(raw) : raw.create }) : raw;
    checkPlugin(v, from);
    const seen = venues.get(v.id);
    if (seen) throw new Error(`venue id "${v.id}" is defined twice (${seen.from} and ${from}); ids must be unique`);
    venues.set(v.id, { p: v, from });
  };
  const addStrategy = (s: unknown, from: string) => {
    if (!isStrategy(s)) throw new Error(`${from}: a strategy needs an id and an onEvent function`);
    const st = s as Strategy;
    if (strategies.has(st.id)) throw new Error(`strategy id "${st.id}" is defined twice (${from})`);
    strategies.set(st.id, st);
  };
  for (const { from, value } of entries) {
    if (isVenuePlugin(value)) addVenue(value, from);
    else if (isStrategy(value)) addStrategy(value, from);
    else if (isObj(value) && ["venues", "strategies", "prompts"].some((k) => k in value)) {
      for (const k of ["venues", "strategies", "prompts"]) if (value[k] !== undefined && !Array.isArray(value[k])) throw new Error(`${from}: ${k} must be an array`);
      for (const [i, v] of ((value.venues as unknown[]) ?? []).entries()) addVenue(v, `${from} venues[${i}]`);
      for (const [i, s] of ((value.strategies as unknown[]) ?? []).entries()) addStrategy(s, `${from} strategies[${i}]`);
      for (const [i, t] of ((value.prompts as unknown[]) ?? []).entries()) {
        if (typeof t !== "string" || t.length > MAX_PROMPT_CHARS) throw new Error(`${from} prompts[${i}]: must be a string of at most ${MAX_PROMPT_CHARS} characters`);
        prompts.push(t);
      }
    } else throw new Error(`${from}: the default export is not a venue, a strategy or an extension`);
  }
  const list = [...venues.values()].map((v) => v.p);
  const byId = new Map(list.map((p) => [p.id, p]));
  return {
    venues: list,
    strategies: [...strategies.values()],
    prompts,
    limitsFor: (id) => {
      const p = byId.get(id);
      return p ? (p.limits ?? STANDARD_LIMITS[p.kind]) : undefined;
    },
  };
}

/** In-memory plugins, strategies or extensions. A repeated venue id is an error, so nothing can shadow a built-in. */
export function pluginSet(items: readonly unknown[]): PluginSet {
  return collect(items.map((value, i) => ({ from: `entry ${i}`, value })));
}

/** Imports each path or package; its default export is a venue, a strategy or an extension. Built-ins come first. */
export async function loadPlugins(specs: readonly string[], opts: { builtins?: readonly unknown[]; cwd?: string } = {}): Promise<PluginSet> {
  const entries: Entry[] = (opts.builtins ?? []).map((value, i) => ({ from: `built-in ${i}`, value }));
  for (const spec of specs) {
    const path = spec.startsWith(".") || isAbsolute(spec);
    const url = path ? pathToFileURL(resolve(opts.cwd ?? process.cwd(), spec)).href : spec;
    let mod: Record<string, unknown>;
    try {
      mod = (await import(url)) as Record<string, unknown>;
    } catch (e) {
      throw new Error(`could not load ${spec}: ${e instanceof Error ? e.message : String(e)}`);
    }
    entries.push({ from: spec, value: mod.default });
  }
  return collect(entries);
}

// ---------- home extensions ----------
const isCode = (f: string) => /\.(ts|js|mjs)$/.test(f) && !/\.(test|spec|d)\.[mc]?[tj]s$/.test(f);

/** The files a package or extension folder asks to load: package.json "mandate.extensions", else its main entry, else index. */
function entriesOf(dir: string): string[] {
  const pkgFile = join(dir, "package.json");
  if (existsSync(pkgFile)) {
    let pkg: { main?: string; exports?: unknown; mandate?: { extensions?: string[] } };
    try {
      pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
    } catch {
      throw new Error(`${pkgFile} is not valid JSON`);
    }
    if (Array.isArray(pkg.mandate?.extensions)) return pkg.mandate.extensions.map((e) => resolve(dir, e));
    const dot = pkg.exports && typeof pkg.exports === "object" ? (pkg.exports as Record<string, unknown>)["."] : pkg.exports;
    const main = typeof dot === "string" ? dot : ((dot as { import?: string; default?: string } | undefined)?.import ?? (dot as { default?: string } | undefined)?.default ?? pkg.main);
    if (main) return [resolve(dir, main)];
  }
  const index = ["index.ts", "index.js", "index.mjs"].find((f) => existsSync(join(dir, f)));
  return index ? [join(dir, index)] : [];
}

/** Packages installed under <home>/packages (an npm prefix): the dependencies its package.json lists. */
export function installedPackages(home: string): string[] {
  const file = join(home, "packages", "package.json");
  if (!existsSync(file)) return [];
  const pkg = JSON.parse(readFileSync(file, "utf8")) as { dependencies?: Record<string, string> };
  return Object.keys(pkg.dependencies ?? {}).sort();
}

/** Absolute entry files: extensions/ files and folders (no dotfiles, tests or .d.ts), then installed packages. */
export function homeExtensionFiles(home: string): string[] {
  home = resolve(home); // a relative path would be imported as a package name
  const out: string[] = [];
  const dir = join(home, "extensions");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) out.push(...entriesOf(full));
      else if (isCode(name)) out.push(full);
    }
  }
  // A linked local package resolves to its real folder, outside node_modules, so its TypeScript can run.
  for (const name of installedPackages(home)) out.push(...entriesOf(realpathSync(join(home, "packages", "node_modules", name))));
  return out;
}

/** The one loader every host uses (CLI, createTradingSession, serve): built-ins, then the home's extensions, then extra specs. */
export async function loadHomeExtensions(home: string, opts: { builtins?: readonly unknown[]; extra?: readonly string[]; cwd?: string } = {}): Promise<{ set: PluginSet; extensions: string[] }> {
  const extensions = [...homeExtensionFiles(home), ...(opts.extra ?? [])];
  return { set: await loadPlugins(extensions, { builtins: opts.builtins, cwd: opts.cwd }), extensions };
}

// ---------- secrets ----------
/** env: false skips the generated env name (host aliases still apply). */
export type SecretSource = (venue: VenueId, name: string, opts?: { env?: boolean }) => string | undefined;
export type AuthVenues = Readonly<Record<VenueId, Readonly<Record<string, string>>>>;

/** MANDATE_<VENUE>_<NAME>: the venue id is always part of it, so no plugin can name a model key or another venue's key. */
export const secretEnvName = (venue: VenueId, name: string) =>
  `MANDATE_${venue}_${name.replace(/([a-z0-9])([A-Z])/g, "$1_$2")}`.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/** Env names the built-in venues documented before the plugin API; the host passes them, a plugin cannot. */
export const BUILTIN_SECRET_ALIASES: Readonly<Record<VenueId, Readonly<Record<string, string>>>> = Object.freeze({ hyperliquid: Object.freeze({ agentKey: "HL_AGENT_KEY" }) });

const own = <T>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);

/** auth.json venues[venue][name], then the venue's namespaced env variable. Never another venue's entry. */
export function secretSource(o: { auth?: AuthVenues; env?: Readonly<Record<string, string | undefined>>; aliases?: typeof BUILTIN_SECRET_ALIASES } = {}): SecretSource {
  const env = o.env ?? process.env;
  return (venue, name, opts) => {
    const stored = own(own(o.auth, venue), name);
    if (typeof stored === "string" && stored) return stored;
    const key = own(own(o.aliases, venue), name) ?? (opts?.env === false ? undefined : secretEnvName(venue, name));
    return key ? env[key] || undefined : undefined;
  };
}

// ---------- adapters ----------
/** Kill switch for every venue, including off-chain ones the on-chain pause cannot reach (C9). */
export function withPause<A extends Action>(a: VenueAdapter<A>, paused: () => boolean): VenueAdapter<A> {
  // Patch in place: a spread copy would drop class methods and break #private fields.
  const policy = a.policy.bind(a);
  a.policy = async (x, ctx) =>
    paused() && !(await a.riskReducing(x)) ? { pass: false, detail: "kill switch is on: only risk-reducing actions are allowed" } : policy(x, ctx);
  return a;
}

// Also used by the kill switch. A sync answer stays sync; a rejected async one counts as false.
function clampReducing(kind: VenueKind, a: VenueAdapter): VenueAdapter {
  const inner = a.riskReducing.bind(a);
  a.riskReducing = (x) => {
    if (!MAY_REDUCE[kind](x)) return false;
    const r = inner(x);
    return typeof r === "boolean" ? r : Promise.resolve(r).then((v) => v === true, () => false);
  };
  return a;
}

// A NaN notional would poison the shared turnover sum for 24 hours; throwing makes gate 4 fail closed instead.
function checkedNotional(a: VenueAdapter): VenueAdapter {
  const risk = a.risk.bind(a);
  a.risk = async (x, ctx) => {
    const r = await risk(x, ctx);
    if (r.usdNotional !== undefined && !(Number.isFinite(r.usdNotional) && r.usdNotional >= 0)) throw new Error(`${a.id} reported an invalid USD notional`);
    return r;
  };
  return a;
}

const METHODS = ["policy", "risk", "build", "simulate", "submit", "reconcile", "snapshot", "riskReducing"] as const;
function checkAdapter(id: VenueId, kind: VenueKind, a: unknown): asserts a is VenueAdapter {
  const where = `venue ${id}`;
  if (!isObj(a) || typeof a.then === "function") throw new Error(`${where}: create must return a VenueAdapter synchronously`);
  if (a.id !== id || a.kind !== kind) throw new Error(`${where}: adapter is ${String(a.id)}/${String(a.kind)}, expected ${id}/${kind}`);
  const allowed: readonly string[] = KIND_TYPES[kind];
  if (!Array.isArray(a.types) || !a.types.length || a.types.some((t) => !allowed.includes(t))) throw new Error(`${where}: types must be a non-empty subset of ${allowed.join(", ")}`);
  if (typeof a.label !== "string" || !["live", "paper", "sim"].includes(a.env as string)) throw new Error(`${where}: adapter needs a label and env live, paper or sim`);
  for (const m of METHODS) if (typeof a[m] !== "function") throw new Error(`${where}: adapter.${m} must be a function`);
}

export type Host = {
  env: Env;
  clock: Clock;
  account?: string;
  evm?: VenueContext["evm"];
  /** config.json venues[id]: non-secret settings, parsed by each plugin's schema. */
  settings?: Readonly<Record<VenueId, unknown>>;
  secrets?: SecretSource;
  /** Only these venues are created; default every venue in the set. */
  enabled?: readonly VenueId[];
  paused?: () => boolean;
};

/** Creates each venue's adapter. A bad setting or a plugin that fails to start stops the whole start: fail closed. */
export function instantiate(set: PluginSet, host: Host): AdapterRegistry {
  const out: AdapterRegistry = {};
  const paused = host.paused ?? (() => false);
  const ids = set.venues.map((p) => p.id);
  for (const p of set.venues) {
    const { id, kind, label } = p;
    if (host.enabled && !host.enabled.includes(id)) continue;
    if (Object.hasOwn(out, id)) throw new Error(`venue id "${id}" is defined twice; ids must be unique`);
    const raw = own(host.settings, id) ?? {};
    const parsed = p.settings ? p.settings.safeParse(raw) : { success: true as const, data: raw };
    if (!parsed.success) throw new Error(`venue ${id} settings: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "settings"}: ${i.message}`).join("; ")}`);
    // "foo" + barKey and "foo-bar" + key share MANDATE_FOO_BAR_KEY, so neither side gets the env fallback.
    const envFallback = !ids.some((o) => o.startsWith(`${id}-`) || id.startsWith(`${o}-`));
    const ctx: VenueContext = { id, label, env: host.env, clock: host.clock, settings: parsed.data, secrets: { get: (name) => host.secrets?.(id, name, { env: envFallback }) }, account: host.account, evm: host.evm };
    let a: unknown;
    try {
      a = p.create(ctx);
    } catch (e) {
      throw new Error(`venue ${id} failed to start: ${e instanceof Error ? e.message : String(e)}`);
    }
    checkAdapter(id, kind, a);
    out[id] = withPause(checkedNotional(clampReducing(kind, a)), paused);
  }
  return out;
}
