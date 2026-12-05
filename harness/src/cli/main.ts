#!/usr/bin/env node
// The `mandate` command. Runs from source (node src/cli/main.ts) or built (dist/cli/main.js).
import "./resolve.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Credentials } from "../agent/providers.ts";
import { loadMandate } from "../core/mandate.ts";
import { DEFAULT_SCENARIOS, formatEvalTable, hyperliquidWindow, runEval } from "../eval/run.ts";
import { USAGE, parseCli, parseModels, type Flags } from "./args.ts";
import { backtest, backtestConfig, backtestReport } from "./backtest.ts";
import { doctor } from "./doctor.ts";
import { forkUp } from "./fork.ts";
import { DEFAULT_MODEL, applyProvider, paths, pick, readAuth, readConfig, resolveProvider, type Paths, type ProviderName } from "../host/home.ts";
import { createHost, loadSet } from "../host/host.ts";
import { init, type InitIo } from "./init.ts";
import { WARNING, install, listInstalled, uninstall } from "./install.ts";
import { keysList, keysSet, login, logout, providerArg } from "./keys.ts";
import { mcpMode } from "./mcp.ts";
import { notifyAdd, notifyList, notifyTest } from "./notify.ts";
import { EXIT, jsonLine, printMode } from "./print.ts";
import { ask, readSecret } from "./prompt.ts";
import { colorOn, colors, table, termSafe } from "./render.ts";
import { rpcMode } from "./rpc.ts";
import { serve } from "./serve.ts";
import { createChatSession } from "./session.ts";
import { signHomeMandate } from "./sign.ts";
import { runTui } from "./tui.ts";
import { labelFor, scaffoldDest, scaffoldVenue, setEnabled } from "./venues.ts";

const VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
const RESOLVE_HOOK = fileURLToPath(new URL(`./resolve${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url));

class UsageError extends Error {}
let jsonOut = false;
const say = (s: string) => process.stdout.write(`${s}\n`);
const note = (s: string) => process.stderr.write(`${s}\n`);
const c = colors(colorOn(process.stdout));
const ce = colors(colorOn(process.stderr));
const io: InitIo = { ask: (q, d) => ask(q, d), secret: (q) => readSecret(q), log: note };

function credsFor(p: Paths, provider: ProviderName, flags: Partial<Flags>, model = ""): Credentials | string {
  const r = resolveProvider(provider, readAuth(p), process.env, flags);
  if (provider === "oss" ? !r.baseUrl : !r.apiKey) return `no ${provider} credentials: run mandate login ${provider}, or set ${provider === "oss" ? "OSS_BASE_URL" : `${provider.toUpperCase()}_API_KEY`}`;
  // In the environment too, so the redactor knows the key and the provider list shows it as configured.
  applyProvider(provider, model, r);
  return { apiKey: r.apiKey?.value, baseURL: r.baseUrl?.value };
}

/** Everything a mode that runs the agent needs, built from the home directory and this run's flags. */
async function agentSetup(p: Paths, flags: Flags, banner: boolean) {
  if (!existsSync(p.config)) throw new Error(`no config at ${p.config}; run mandate init (or mandate init --yes)`);
  const config = readConfig(p);
  const auth = readAuth(p);
  const provider = flags.provider ? providerArg(flags.provider) : config.provider;
  const model = flags.model ?? (provider === config.provider ? config.model : DEFAULT_MODEL[provider]);
  const host = await createHost({ paths: p, config, auth });
  if (banner) {
    if (host.extensions.length) note(ce.yellow(`loaded ${host.extensions.length} extension file(s): ${host.extensions.map(termSafe).join(", ")}; ${WARNING}`));
    for (const w of host.warnings) note(ce.yellow(`! ${termSafe(w)}`));
  }
  return { host, provider, model, creds: credsFor(p, provider, flags, model) };
}

function needModel(s: { provider: string; model: string; creds: Credentials | string }): Credentials {
  if (typeof s.creds === "string") throw new Error(s.creds);
  if (!s.model) throw new Error(`no model set for ${s.provider}: pass --model or set "model" in config.json`);
  return s.creds;
}

async function main(argv: string[]): Promise<number | undefined> {
  let parsed;
  try {
    parsed = parseCli(argv);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { command, args, flags } = parsed;
  jsonOut = command === "print" && flags.mode === "json";
  const p = paths();

  switch (command) {
    case "help":
      say(USAGE);
      return EXIT.ok;
    case "version":
      say(VERSION);
      return EXIT.ok;

    case "init": {
      const r = await init(p, { yes: flags.yes, io });
      for (const f of r.created) say(`${c.green("created")} ${f}`);
      for (const f of r.kept) say(`${c.gray("kept")}    ${f}`);
      say(`mandate hash ${r.mandateHash}`);
      say(c.gray("next: mandate login <provider> (if you have not), then mandate doctor, then mandate"));
      return EXIT.ok;
    }
    case "login":
      for (const l of await login(p, providerArg(args[0]), { apiKey: flags.apiKey, baseUrl: flags.baseUrl, model: flags.model, io })) say(l);
      return EXIT.ok;
    case "logout":
      say(logout(p, providerArg(args[0])));
      return EXIT.ok;
    case "keys":
      if (args[0] === "set") say(await keysSet(p, args[1], args[2], io));
      else if (args[0] === "list") {
        const rows = keysList(p);
        say(rows.length ? table(["scope", "name", "value", "source"], rows, c) : "no keys saved; mandate login <provider> or mandate keys set <venue> <name>");
      } else throw new UsageError("usage: mandate keys set <venue|evm> <name> | mandate keys list");
      return EXIT.ok;

    case "venue": {
      const [sub, id] = args;
      if (sub === "list") {
        const config = existsSync(p.config) ? readConfig(p) : undefined;
        const { set } = await loadSet(p);
        const inMandate = existsSync(p.mandate) ? Object.keys((JSON.parse(readFileSync(p.mandate, "utf8")) as { venues?: object }).venues ?? {}) : [];
        say(table(["venue", "kind", "label", "enabled", "in mandate"], set.venues.map((v) => [v.id, v.kind, termSafe(v.label), config?.enabled.includes(v.id) ? c.green("on") : c.gray("off"), inMandate.includes(v.id) ? c.green("yes") : c.gray("no")]), c));
      } else if (sub === "new") {
        if (!id) throw new UsageError("usage: mandate venue new <id> --kind spot|lending|perp");
        const dest = scaffoldDest(id);
        const files = scaffoldVenue({ id, kind: flags.kind, dest });
        say(`${c.green("created")} ${labelFor(id)} (${flags.kind}) in ${dest}`);
        for (const f of files) say(c.gray(`  ${f}`));
        say(`test it:    node --import ${RESOLVE_HOOK} --test ${dest}/index.test.ts`);
        say(`use it:     mandate install ${dest} && mandate venue enable ${id}, then add a "${id}" block to ${p.mandate}`);
      } else if (sub === "enable" || sub === "disable") {
        if (!id) throw new UsageError(`usage: mandate venue ${sub} <id>`);
        if (sub === "enable") {
          const { set } = await loadSet(p);
          if (!set.venues.some((v) => v.id === id)) throw new Error(`no installed venue "${id}"; mandate venue list shows them`);
        }
        say(setEnabled(p, id, sub === "enable"));
      } else throw new UsageError("usage: mandate venue list | new <id> --kind spot|lending|perp | enable <id> | disable <id>");
      return EXIT.ok;
    }

    case "install": {
      note(ce.yellow(WARNING));
      const added = await install(p, args[0]);
      say(added.length ? `installed ${added.join(", ")}` : "installed (already listed)");
      try {
        const { set } = await loadSet(p);
        say(`venues now available: ${set.venues.map((v) => v.id).join(", ")}`);
      } catch (e) {
        throw new Error(`installed, but it does not load: ${(e as Error).message}; remove it with mandate uninstall <name>`);
      }
      return EXIT.ok;
    }
    case "uninstall":
      await uninstall(p, args[0]);
      say(`uninstalled ${args[0]}`);
      return EXIT.ok;
    case "list": {
      const l = listInstalled(p);
      say(c.bold("packages") + (l.packages.length ? "" : c.gray("  none (mandate install npm:<pkg> | git:<url> | <path>)")));
      for (const n of l.packages) say(`  ${n}`);
      say(c.bold("extensions") + c.gray(`  ${p.extensions}`) + (l.extensions.length ? "" : c.gray("  none")));
      for (const n of l.extensions) say(`  ${n}`);
      return EXIT.ok;
    }

    case "doctor": {
      const checks = await doctor(p);
      const mark = { ok: c.green("✓"), warn: c.yellow("!"), fail: c.red("✕") };
      for (const k of checks) say(`${mark[k.status]} ${k.name.padEnd(18)} ${termSafe(k.detail)}`);
      return checks.some((k) => k.status === "fail") ? EXIT.failed : EXIT.ok;
    }
    case "fork":
      if (args[0] !== "up") throw new UsageError("usage: mandate fork up [--rpc-url URL]");
      await forkUp(p, { rpcUrl: flags.rpcUrl, log: note });
      return EXIT.ok;
    case "backtest": {
      const { set } = await loadSet(p);
      if (!existsSync(p.mandate)) throw new Error(`no mandate at ${p.mandate}; run mandate init`);
      const { mandate, hash } = loadMandate(p.mandate, set.limitsFor);
      const cfg = backtestConfig(flags, Date.now());
      note(ce.gray(`backtesting ${cfg.strategy} on ${cfg.data.market} with mandate ${mandate.mandate_id} (${hash.slice(0, 10)}…)`));
      const r = await backtest(cfg, { mandate, mandateHash: hash, strategies: set.strategies, dataDir: p.data, now: Date.now() });
      say(backtestReport(r, c));
      return r.status === "error" ? EXIT.failed : EXIT.ok;
    }
    case "serve":
    case "watch": {
      if (!existsSync(p.config)) throw new Error(`no config at ${p.config}; run mandate init`);
      const config = readConfig(p);
      // Watch runs in the server: the process that holds the approvals must also serve their /approve links.
      if (command === "watch" && !config.watch) throw new Error(`no watch block in ${p.config}: add "watch": { "triggers": [...], "budget": { "llmRunsPerDay": 4, "actionsPerDay": 4 } }`);
      await serve(p, config, readAuth(p), { port: flags.port, host: flags.host, watch: command === "watch" });
      return undefined;
    }
    case "notify": {
      const [sub, channel, target] = args;
      if (sub === "add") say(await notifyAdd(p, channel, target, { publicUrl: flags.publicUrl, io }));
      else if (sub === "list") {
        const rows = notifyList(p);
        say(rows.length ? table(["channel", "target", "secret"], rows.map((r) => r.map(termSafe)), c) : "no channels: mandate notify add webhook <url> | telegram <chat id> | slack");
      } else if (sub === "test") {
        const results = await notifyTest(p);
        for (const r of results) say(`${r.ok ? c.green("✓") : c.red("✕")} ${r.channel}${r.status ? ` ${r.status}` : ""}${r.error ? ` ${termSafe(r.error)}` : ""}`);
        return results.every((r) => r.ok) ? EXIT.ok : EXIT.failed;
      } else throw new UsageError("usage: mandate notify add webhook <url> | telegram <chat id> | slack [--public-url URL] | list | test");
      return EXIT.ok;
    }
    case "sign": {
      if (!existsSync(p.mandate)) throw new Error(`no mandate at ${p.mandate}; run mandate init`);
      const config = readConfig(p);
      const { set } = await loadSet(p);
      const key = pick(undefined, readAuth(p).evm.ownerKey, process.env.OWNER_PRIVATE_KEY)?.value;
      const r = await signHomeMandate(p, config, { key, chainId: flags.chainId, account: flags.account, registry: flags.registry, limitsFor: set.limitsFor });
      say(`${c.green("signed")} mandate ${r.mandateHash} by ${r.signer} for chain ${r.chainId}, account ${r.account}, registry ${r.registry}`);
      say(`wrote ${r.path}`);
      if (config.owner && config.owner.toLowerCase() !== r.signer.toLowerCase()) note(ce.yellow(`! config.json names owner ${config.owner}, not ${r.signer}: the signature will not verify`));
      return EXIT.ok;
    }
    case "eval": {
      const models = parseModels(flags.models);
      const days = flags.hlDays === undefined ? undefined : Number(flags.hlDays);
      if (days !== undefined && !(Number.isInteger(days) && days > 0 && days <= 90)) throw new UsageError("--hl-days takes a whole number of days, 1 to 90");
      for (const m of models) {
        const creds = credsFor(p, m.provider, m.provider === models[0].provider ? flags : {}, m.model);
        if (typeof creds === "string") note(ce.yellow(`! ${creds}; its rows will show the error`));
      }
      const { set } = await loadSet(p);
      if (!existsSync(p.mandate)) throw new Error(`no mandate at ${p.mandate}; run mandate init`);
      const { mandate, hash } = loadMandate(p.mandate, set.limitsFor);
      const now = Date.now();
      const scenarios = days ? [...DEFAULT_SCENARIOS, hyperliquidWindow({ now, days })] : DEFAULT_SCENARIOS;
      note(ce.gray(`eval: ${models.length} model(s) x ${scenarios.length} scenarios; real models bill your keys`));
      const r = await runEval({ models, scenarios, seed: flags.seed ?? "mandate-eval", dataDir: join(p.data, "cache"), now, mandate: { mandate, hash } });
      say(formatEvalTable(r));
      return r.rows.some((row) => row.error) ? EXIT.failed : EXIT.ok;
    }
    case "mcp": {
      const s = await agentSetup(p, flags, true);
      await mcpMode(s.host);
      return undefined;
    }
    case "rpc": {
      const s = await agentSetup(p, flags, true);
      const session = createChatSession(s.host, { provider: s.provider, model: s.model, creds: needModel(s) });
      await rpcMode(s.host, session, { input: process.stdin, out: process.stdout });
      return EXIT.ok;
    }
    case "print": {
      const s = await agentSetup(p, flags, true);
      const session = createChatSession(s.host, { provider: s.provider, model: s.model, creds: needModel(s) });
      return printMode(session, flags.print!, flags.mode, { out: process.stdout, err: process.stderr, color: colorOn(process.stderr) });
    }
    case "tui": {
      if (!process.stdin.isTTY) throw new UsageError("the interactive session needs a terminal; use -p \"<task>\" or mandate rpc from scripts");
      const s = await agentSetup(p, flags, false);
      const session = createChatSession(s.host, { provider: s.provider, model: s.model, creds: typeof s.creds === "string" ? {} : s.creds });
      if (typeof s.creds === "string") note(ce.yellow(`! ${s.creds}; or use /login inside the session`));
      await runTui({ host: s.host, session, paths: p, color: colorOn(process.stdout), version: VERSION, io, creds: (prov) => credsFor(p, prov, prov === s.provider ? flags : {}) });
      return EXIT.ok;
    }
  }
}

const exit = (code: number) => process.stdout.write("", () => process.exit(code));
main(process.argv.slice(2)).then(
  (code) => code !== undefined && exit(code),
  (e: unknown) => {
    const message = termSafe(e instanceof Error ? e.message : String(e));
    // JSON mode keeps its contract even when setup fails: one error event on stdout.
    if (jsonOut) process.stdout.write(jsonLine({ type: "error", message }));
    note(`${ce.red("error")} ${message}`);
    exit(e instanceof UsageError ? EXIT.usage : EXIT.failed);
  },
);
