// mandate backtest: the simulator with your home mandate and any strategies your extensions add. Prints the metrics
// with and without the mandate and how many intents each gate stopped.
import { join } from "node:path";
import type { Mandate } from "../core/mandate.ts";
import { RunConfigSchema } from "../sim/api.ts";
import { loadData } from "../sim/data/load.ts";
import { runBacktest } from "../sim/engine.ts";
import { SCENARIOS } from "../sim/scenarios.ts";
import { strategies as builtins } from "../sim/strategies/index.ts";
import type { Metrics, RunConfig, RunResult, Strategy } from "../sim/types.ts";
import { colors, table, type Colors } from "./render.ts";

export type BacktestFlags = { strategy?: string; market?: string; days?: string; scenario?: string; interval?: string; seed?: string; cash?: string; synthetic?: boolean };
const HOUR = 3_600_000;
const INTERVAL: Record<string, number> = { "1h": HOUR, "4h": 4 * HOUR, "1d": 24 * HOUR };
const START_PX: Record<string, number> = { ETH: 3_000, BTC: 60_000 };

const num = (v: string | undefined, def: number, name: string) => {
  const n = v === undefined ? def : Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
  return n;
};

export function backtestConfig(f: BacktestFlags, now: number): RunConfig {
  const market = (f.market ?? "ETH").toUpperCase();
  const interval = f.interval ?? "1h";
  const intervalMs = INTERVAL[interval];
  if (!intervalMs) throw new Error("--interval must be 1h, 4h or 1d");
  const days = num(f.days, 90, "days");
  if (f.scenario && !Object.hasOwn(SCENARIOS, f.scenario)) throw new Error(`unknown scenario "${f.scenario}"; scenarios: ${Object.keys(SCENARIOS).join(", ")}`);
  const raw = {
    seed: f.seed ?? "mandate-cli",
    strategy: f.strategy ?? "mean-reversion",
    initialCashUsd: num(f.cash, 10_000, "cash"),
    feesBps: { taker: 4.5, maker: 1.5 },
    enforceMandate: true,
    data: f.synthetic
      ? { source: "synthetic", model: "gbm", market, startPx: START_PX[market] ?? 100, bars: Math.ceil((days * 24 * HOUR) / intervalMs), intervalMs, drift: 0, vol: 0.6 }
      : { source: "hyperliquid", market, interval, start: Math.floor(now - days * 24 * HOUR), end: Math.floor(now) },
    ...(f.scenario ? { scenarios: [{ id: f.scenario, at: 0.5 }] } : {}),
  };
  const r = RunConfigSchema.safeParse(raw);
  if (!r.success) throw new Error(r.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data as RunConfig;
}

export async function backtest(cfg: RunConfig, o: { mandate: Mandate; mandateHash: `0x${string}`; strategies?: readonly Strategy[]; dataDir: string; now: number; onProgress?: (p: number) => void }): Promise<RunResult> {
  const all = [...builtins, ...(o.strategies ?? [])];
  const strategy = all.find((s) => s.id === cfg.strategy);
  if (!strategy) throw new Error(`unknown strategy "${cfg.strategy}"; strategies: ${all.map((s) => s.id).join(", ")}`);
  const data = await loadData(cfg.data, cfg.seed, { now: o.now, cacheDir: join(o.dataDir, "cache") });
  return runBacktest(cfg, { strategy, data, mandate: { mandate: o.mandate, hash: o.mandateHash }, onProgress: o.onProgress });
}

const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
const ROWS: [string, (m: Metrics) => string][] = [
  ["return", (m) => pct(m.totalReturnPct)],
  ["CAGR", (m) => pct(m.cagrPct)],
  ["volatility", (m) => `${m.volAnnPct.toFixed(1)}%`],
  ["Sharpe", (m) => m.sharpe.toFixed(2)],
  ["Sortino", (m) => m.sortino.toFixed(2)],
  ["max drawdown", (m) => `${m.maxDrawdownPct.toFixed(2)}%`],
  ["win rate", (m) => `${m.winRatePct.toFixed(1)}%`],
  ["trades", (m) => String(m.trades)],
  ["turnover", (m) => `$${Math.round(m.turnoverUsd).toLocaleString("en-US")}`],
  ["fees", (m) => `$${m.feesUsd.toFixed(2)}`],
  ["funding", (m) => `$${m.fundingUsd.toFixed(2)}`],
];

export function backtestReport(r: RunResult, c: Colors = colors(false)): string {
  if (r.status === "error") return `${c.red("backtest failed")} ${r.error ?? ""}`;
  const d = r.config.data;
  const head = `${c.bold(r.config.strategy)} on ${d.market} ${d.source === "synthetic" ? "(synthetic)" : `${d.interval}, Hyperliquid`} · ${r.equity.length} bars · run ${r.runId}`;
  const metrics = table(["metric", "with mandate", "without"], ROWS.map(([name, f]) => [name, f(r.metrics), r.baselineMetrics ? f(r.baselineMetrics) : "—"]), c, [1, 2]);
  const gates = Object.entries(r.gateRejections).sort((a, b) => b[1] - a[1]);
  const rejections = gates.length ? table(["gate", "intents stopped"], gates.map(([g, n]) => [g, String(n)]), c, [1]) : c.gray("no intent was stopped by a gate");
  return [head, "", metrics, "", c.bold("gate rejections"), rejections].join("\n");
}
