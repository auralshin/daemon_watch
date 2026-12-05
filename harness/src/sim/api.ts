// The simulator's public entry point for the server: parses untrusted configs, loads data and strategies.
import { z } from "zod";
import { loadMandate } from "../core/mandate.ts";
import { VENUE_ID, wallClock } from "../core/types.ts";
import type { Metrics, PaperConfig, RunConfig, RunResult, ScenarioId, SimApi, Strategy } from "./types.ts";
import { strategies as registered } from "./strategies/index.ts";
import { SimClock } from "./clock.ts";
import { runBacktest, runIdFor } from "./engine.ts";
import { loadData } from "./data/load.ts";
import { startPaper } from "./paper.ts";
import { SCENARIOS, scenarioList } from "./scenarios.ts";

const MANDATE = loadMandate(new URL("../../mandate.json", import.meta.url));

const sym = z.string().max(10).regex(/^[A-Z0-9]{2,10}$/);
const venueId = z.string().max(32).regex(VENUE_ID);
const DataSpecSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("hyperliquid"), market: sym, interval: z.enum(["1h", "4h", "1d"]), start: z.number().int().nonnegative(), end: z.number().int().positive() }),
  z.strictObject({
    source: z.literal("synthetic"),
    model: z.enum(["gbm", "merton"]),
    market: sym,
    startPx: z.number().positive().finite(),
    bars: z.number().int().min(2).max(50_000),
    intervalMs: z.number().int().min(60_000).max(7 * 86_400_000),
    drift: z.number().min(-50).max(50),
    vol: z.number().min(0).max(10),
    jumpIntensity: z.number().min(0).max(1000).optional(),
    jumpMean: z.number().min(-1).max(1).optional(),
    jumpVol: z.number().min(0).max(2).optional(),
  }),
]);
const common = {
  seed: z.string().min(1).max(64),
  strategy: z.string().min(1).max(64),
  params: z.record(z.string().max(64), z.union([z.number().finite(), z.string().max(100), z.boolean()])).optional(),
  initialCashUsd: z.number().positive().max(1e9),
  // Negative maker fee = rebate (Hyperliquid's top tiers).
  feesBps: z.strictObject({ taker: z.number().min(0).max(100), maker: z.number().min(-1).max(100) }),
  enforceMandate: z.boolean(),
  frictions: z.strictObject({ halfSpreadBps: z.number().min(0).max(1000).optional(), impactMult: z.number().min(0).max(100).optional() }).optional(),
  venues: z.strictObject({ spot: venueId.optional(), lending: venueId.optional(), perp: venueId.optional() }).optional(),
};
const scenarioId = z.enum(Object.keys(SCENARIOS) as [ScenarioId, ...ScenarioId[]]);
export const RunConfigSchema = z.strictObject({ ...common, data: DataSpecSchema, scenarios: z.array(z.strictObject({ id: scenarioId, at: z.number().finite() })).max(16).optional() });
export const PaperConfigSchema = z.strictObject({ ...common, market: sym, intervalMs: z.number().int().min(60_000).max(86_400_000) });

const ZERO: Metrics = { totalReturnPct: 0, cagrPct: 0, volAnnPct: 0, sharpe: 0, sortino: 0, maxDrawdownPct: 0, calmar: 0, winRatePct: 0, profitFactor: 0, trades: 0, turnoverUsd: 0, feesUsd: 0, fundingUsd: 0, exposureTimePct: 0 };

function strategyFor(id: string): Strategy {
  const s = registered.find((x) => x.id === id);
  if (!s) throw new Error(`unknown strategy "${id}"`);
  return s;
}

const issues = (e: z.ZodError) => e.issues.slice(0, 3).map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; ");

export const sim: SimApi = {
  strategies: () => registered.map(({ id, name, description, kind, warmup, defaults }) => ({ id, name, description, kind, warmup, defaults: { ...defaults } })),
  scenarios: scenarioList,
  async runBacktest(raw, onProgress) {
    try {
      const parsed = RunConfigSchema.safeParse(raw);
      if (!parsed.success) throw new Error(issues(parsed.error));
      const cfg = parsed.data as RunConfig;
      const data = await loadData(cfg.data, cfg.seed, { now: wallClock.now() });
      return await runBacktest(cfg, { strategy: strategyFor(cfg.strategy), data, mandate: MANDATE, onProgress });
    } catch (e) {
      const r: RunResult = { runId: runIdFor(raw), config: raw, status: "error", error: (e as Error).message.slice(0, 300), equity: [], drawdown: [], trades: [], metrics: ZERO, gateRejections: {}, scenarioMarkers: [], dataHash: "" };
      return r;
    }
  },
  startPaper(raw, onUpdate) {
    const parsed = PaperConfigSchema.safeParse(raw);
    if (!parsed.success) throw new Error(issues(parsed.error));
    const cfg = parsed.data as PaperConfig;
    return startPaper(cfg, onUpdate, { strategy: strategyFor(cfg.strategy), mandate: MANDATE });
  },
  clock: (start) => new SimClock(start),
};
