// The server: wires config, venues, the pipeline and the stores, then listens. The routes are in server/routes.ts.
import { createServer } from "node:http";
import { join } from "node:path";
import { config } from "./server/config.ts";
import { evm, onchainMandate, publicClient } from "./server/chain.ts";
import { record } from "./server/feed.ts";
import { HttpError, json, publicError } from "./server/http.ts";
import { createRouter } from "./server/routes.ts";
import { createRuns } from "./server/runs.ts";
import { createSse } from "./server/sse.ts";
import { createPipeline, type FeedRecord } from "./core/pipeline.ts";
import { createPortfolio } from "./core/portfolio.ts";
import { isExpired } from "./core/mandate.ts";
import { wallClock, type Pipeline, type Portfolio, type VenueAdapter, type VenueId } from "./core/types.ts";
import { ApprovalStore } from "./security/approvals.ts";
import { MemoryStore, catalogueFromMandate } from "./security/memory.ts";
import { cleanDeep, safeText } from "./security/secrets.ts";
import { withoutInvisible } from "./security/sanitize.ts";
import { isPaused, scenarioList, syncPaused } from "./server/admin.ts";
import { readRecords, startEnsSync } from "./server/ens.ts";
import { createUsage } from "./server/edge.ts";
import { createDemo } from "./server/demo.ts";
import { providers } from "./agent/providers.ts";
import { promptProfile } from "./agent/prompts.ts";
import { DEFAULT_TASK } from "./agent/run.ts";
import { createNotifier, type ChannelResult } from "./notify/notify.ts";
import { checkRpcChain, startVenues } from "./host/host.ts";
import { authModeWarning } from "./host/home.ts";
import { agentRunAllowed, cachedRead, createAnalytics } from "./server/serve-api.ts";

const d = config.deployment;
const m = config.mandate;
/** Paper has no chain: no EVM venues, no on-chain reads, no venue keys. */
const chainOn = config.env !== "paper";
const context = { env: config.env === "paper" ? ("paper" as const) : ("live" as const), clock: wallClock, mandate: m, mandateHash: config.mandateHash };
const warnings: string[] = [];
const looseAuth = config.home && authModeWarning(config.home);
if (looseAuth) warnings.push(looseAuth);
if (chainOn) await checkRpcChain(publicClient, d.chainId, config.rpcUrl, config.env === "live", warnings);

// ---------- wiring ----------
// Its own approvals file: one live store per file, and the CLI may run on this home at the same time.
const approvals = new ApprovalStore(wallClock.now, { ...(chainOn ? { chainId: d.chainId, account: d.account } : {}), mandateHash: config.mandateHash, policyVersion: m.version }, config.stateDir && join(config.stateDir, "approvals-serve.jsonl"));
// Plugins get the session key's clients only, never the human owner's wallet.
const { ownerWallet: _owner, ...agentEvm } = evm;
const adapters = startVenues(config.plugins.set, {
  env: context.env,
  clock: wallClock,
  account: chainOn ? d.account : undefined,
  evm: chainOn ? agentEvm : undefined,
  settings: config.settings,
  secrets: config.secrets,
  enabled: config.enabled,
  paused: isPaused,
}, warnings);
for (const id of config.enabled) if (!config.plugins.set.venues.some((v) => v.id === id)) warnings.push(`venue ${id} is enabled but not installed`);
// One snapshot round per 5 s tick at most (Hyperliquid info weight, C22); executes invalidate it.
const portfolio = createPortfolio({ adapters, mandate: m, clock: wallClock, ttlMs: 5000, dataDir: config.stateDir });
const known = [d.account, d.registry, d.hook, d.router, d.aaveV3Pool, d.aaveV4Spoke, d.usdc, d.weth, d.wbtc].map((a) => a.toLowerCase());
const memory = new MemoryStore(config.memoryFile, () => ({ ...catalogueFromMandate(m), addresses: new Set(known) }));
const installed = Object.values(adapters).filter((a) => a !== undefined);
const installedKinds = installed.map((a) => ({ id: a.id, kind: a.kind }));

// Out-of-band approvals: every new approval, held at gate 4 or asked for by the agent, is announced once.
const notifier = config.notify ? createNotifier(config.notify.config, config.notify.secrets) : undefined;
const notified = new Map<string, (ChannelResult & { at: number })[]>();
if (notifier) {
  const request = approvals.request.bind(approvals);
  approvals.request = (action, meta) => {
    const a = request(action, meta);
    if (!notified.has(a.id)) {
      notified.set(a.id, []);
      if (notified.size > 1000) notified.delete(notified.keys().next().value!);
      void notifier.send({ type: "needs-approval", approval: a }).then((rs) => notified.set(a.id, rs.map((r) => ({ ...r, at: wallClock.now() }))));
    }
    return a;
  };
}

/**
 * The one Pipeline object every caller shares. It records the usage the pipeline keeps private, and cleans
 * results, because gate details can echo rejected input (hidden characters) or error text (secrets).
 */
const usage = createUsage();
const analytics = createAnalytics(installed.map((a) => a.id));
function tracked(p: Pipeline): Pipeline {
  return {
    preview: async (raw, ctx) => cleanDeep(await p.preview(raw, ctx)),
    async execute(raw, ctx) {
      const r = await p.execute(raw, ctx);
      const now = ctx.clock.now();
      usage.add(r, ctx.actor, now);
      const clean = cleanDeep(r);
      analytics.add(clean, raw, now);
      return clean;
    },
  };
}
// Invalidate inside the pipeline's execute queue, so the next queued action's gate 4 sees this fill.
const recordAndInvalidate = (e: FeedRecord) => {
  if (e.status === "executed") portfolio.invalidate();
  record(e);
};
// Anonymous callers (demo steps, visitors' agent runs) share a fifth of the daily turnover; the operator keeps the rest.
const core = createPipeline({ adapters, approvals, portfolio: portfolio.forRisk, record: recordAndInvalidate, dryRun: config.dryRun, publicTurnoverShare: 0.2, dataDir: config.stateDir });
const pipeline = tracked(core);
const publicPipeline: Pipeline = { preview: pipeline.preview, execute: (raw, ctx) => pipeline.execute(raw, { ...ctx, publicCaller: true }) };
const demo = createDemo(publicPipeline);

/** Venue errors are raw error text: they can echo an RPC URL with its key. */
const publicPortfolio = (pf: Portfolio): Portfolio => ({ ...pf, venues: pf.venues.map((v) => (v.error ? { ...v, error: safeText(v.error, 300) } : v)) });

async function mandateView() {
  const now = wallClock.now();
  const used = usage.view(now);
  const [onchain, pf, openOrders] = await Promise.all([
    chainOn ? onchainMandate().catch((e: unknown) => ({ error: publicError(e) }) as const) : ({ error: "paper mode: no chain" } as const),
    portfolio.get(),
    (adapters.hyperliquid as (VenueAdapter & { openOrders?: () => Promise<unknown[]> }) | undefined)?.openOrders?.().then((o) => o.length, () => undefined),
  ]);
  const snap = (v: VenueId) => pf.venues.find((s) => s.venue === v);
  const venues = Object.fromEntries(
    Object.entries(m.venues).map(([id, limits]) => {
      const venue = id as VenueId;
      const s = snap(venue);
      const debt = s?.positions.filter((p) => p.kind === "lending" && p.usd < 0).reduce((t, p) => t - p.usd, 0);
      return [venue, { limits, used: { tradeUsd: used.tradeUsd(venue), borrowUsd: debt, leverage: s?.leverage, openOrders: venue === "hyperliquid" ? openOrders : undefined } }];
    }),
  );
  const onchainHash = "error" in onchain ? undefined : onchain.mandateHash;
  return {
    ...m,
    venues,
    portfolio: {
      ...m.portfolio,
      turnoverUsedUsd: core.turnoverUsd(now),
      grossExposureUsd: pf.grossExposureUsd,
      drawdown24hPct: pf.risk.drawdown24hPct,
      actionsLastMinute: used.actionsLastMinute,
    },
    status: isExpired(m, now) ? "expired" : isPaused() || ("status" in onchain && onchain.status !== "active") ? "paused" : "active",
    mandateHash: config.mandateHash,
    mandateFileMatches: onchainHash === config.mandateHash,
    onchainHash,
    ...("error" in onchain ? { onchainError: onchain.error } : {}),
    signature: config.signature,
    owner: config.owner,
  };
}

const appState = cachedRead(async () => {
  // ENS text is public and writable by whoever holds the name: untrusted.
  const ensView = !chainOn ? Promise.resolve({}) : readRecords().then(
    (records) => ({ records: Object.fromEntries(Object.entries(records).map(([k, v]) => [k, withoutInvisible(v).slice(0, 2000)])) }),
    (e: unknown) => ({ error: publicError(e) }),
  );
  const [mandate, ens] = await Promise.all([mandateView(), ensView]);
  const llm = providers();
  return {
    chainId: d.chainId,
    env: { evm: chainOn ? config.env : "off", hyperliquid: config.hl.mode, hyperliquidNetwork: config.hl.network },
    hyperliquidNetwork: config.hl.network,
    ...(notifier ? { notify: { channels: notifier.channels } } : {}),
    dryRun: config.dryRun,
    explorerUrl: config.explorerUrl,
    ens: { name: config.ens.name, explorerUrl: config.ens.explorerUrl, ...ens },
    contracts: { registry: d.registry, hook: d.hook, router: d.router, account: d.account, poolManager: d.poolManager, healthCheck: d.healthCheck, aaveV3Pool: d.aaveV3Pool, aaveV4Spoke: d.aaveV4Spoke },
    mandate,
    venues: installed.map((a) => ({ id: a.id, kind: a.kind, label: a.label, env: a.env, types: a.types })),
    llm: { ...llm, profiles: llm.providers.flatMap((p) => p.models.map((model) => ({ provider: p.id, model, ...promptProfile(p.id, model) }))) },
    defaultTask: DEFAULT_TASK,
    adminEnabled: !!config.adminToken && !!config.ownerKey,
    demoSteps: Object.entries(demo).map(([id, s]) => ({ id, title: s.title, admin: !!s.admin })),
    scenarios: scenarioList(),
  };
}, 3000);

const sse = createSse();

// Always on: paper fills, NAV samples for the drawdown breaker, and the live portfolio for the UI.
setInterval(() => {
  portfolio.get().then((pf) => sse.size() && sse.broadcast("portfolio", publicPortfolio(pf)), (e: Error) => console.error("[portfolio]", e.message));
  syncPaused().catch((e: Error) => console.error("[pause] could not read the on-chain switch, off-chain venues stay paused:", e.message));
}, 5000).unref();

// ---------- agent and sim runs ----------
const runs = createRuns({
  pipeline, memory, approvals, context, portfolio: portfolio.get, venues: installedKinds, notify: notifier?.send, broadcast: sse.broadcast,
});

const STATIC = new URL("../web/dist/", import.meta.url);
const route = createRouter({ ...sse, ...runs, appState, portfolio, publicPortfolio, adapters, pipeline, publicPipeline, memory, approvals, notified, notifier, analytics, demo, context, mandateView, staticDir: STATIC });

await syncPaused().catch((e: Error) => console.error("[boot] could not read the on-chain pause state, off-chain venues stay paused until it can:", e.message));
if (!config.signature.ok && config.signatureExpected) warnings.push(`mandate not signed by the owner: ${config.signature.reason}`);
if (config.allowMainnet && config.env === "live") warnings.push("allowMainnet is on: live orders can reach mainnet");
createServer((req, res) => {
  route(req, res).catch((e: unknown) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) json(res, status, { error: safeText(e instanceof Error ? e.message : String(e), 300) });
    else res.end();
  });
}).listen(config.port, config.host, () => {
  console.error(`harness listening on ${config.host}:${config.port} (${config.env}, chain ${d.chainId}, Hyperliquid ${config.hl.mode} ${config.hl.network}, ${config.dryRun ? "DRY-RUN" : "LIVE"})`);
  for (const w of warnings) console.error(`warning: ${w}`);
  if (!config.agentToken) console.error(`AGENT_TOKEN unset: /mcp, /api/preview and /api/execute accept loopback callers only${agentRunAllowed(config, () => false) ? "" : config.adminToken ? "; agent runs from the web need the admin token" : "; agent runs from the web are off"}`);
  if (!config.adminToken) console.error("admin disabled: ADMIN_TOKEN unset");
  if (config.ens.key && chainOn) startEnsSync();
  if (runs.watcher && config.watchStart) {
    runs.watcher.start();
    console.error(`watch mode on: ${runs.watcher.status().triggers.length} trigger(s), checked every ${runs.watcher.status().intervalMs / 1000}s`);
  }
});
