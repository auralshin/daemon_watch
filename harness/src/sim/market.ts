// Market state as the simulator sees it: the scenario-transformed path, spread, depth, funding and oracles.
import type { Clock } from "../core/types.ts";
import type { Bar, MarketView } from "./types.ts";
import { overlayAt, SCENARIOS, type ActiveScenario, type Overlay } from "./scenarios.ts";
import { YEAR_MS } from "./data/synthetic.ts";

export const DEFAULT_HALF_SPREAD_BPS = 1;
/** Book depth near mid, used for the depth-share gate (live-like, not read from the venue). */
const BOOK_DEPTH_USD: Record<string, number> = { ETH: 3e6, BTC: 5e6 };
const FALLBACK_DAILY_VOLUME_USD = 5e8;
const HISTORY_CAP = 5000;

export const baseOf = (asset: string) => (asset === "WETH" ? "ETH" : asset === "WBTC" ? "BTC" : asset);
export const isStable = (asset: string) => asset === "USDC";

export class Market implements MarketView {
  readonly market: string;
  readonly intervalMs: number;
  readonly halfSpread: number;
  private readonly clock: Clock;
  private readonly active: readonly ActiveScenario[];
  private readonly bars: Bar[] = [];
  private px = Number.NaN;
  private funding = 0;
  private frozen: { px: number; usdc: number } | undefined;

  constructor(o: { market: string; intervalMs: number; clock: Clock; scenarios?: readonly ActiveScenario[]; halfSpreadBps?: number }) {
    this.market = o.market;
    this.intervalMs = o.intervalMs;
    this.clock = o.clock;
    this.active = o.scenarios ?? [];
    this.halfSpread = o.halfSpreadBps ?? DEFAULT_HALF_SPREAD_BPS;
  }

  overlay(t = this.clock.now()): Overlay {
    return overlayAt(this.active, t);
  }

  /** Applies price overlays to a base bar; the close is sampled just inside the bar so a gap lands on the next open. */
  transform(b: Bar): Bar {
    const t0 = b.t, t1 = b.t + this.intervalMs - 1;
    if (!this.active.some((a) => a.start <= t1)) return b;
    const m = (t: number) => overlayAt(this.active, t).priceMult;
    const samples = [t0, t1];
    for (let i = 1; i < 12; i++) samples.push(t0 + (i * (t1 - t0)) / 12);
    for (const a of this.active) {
      const d = SCENARIOS[a.id];
      if (d.gap) continue;
      for (const k of [a.start, a.start + 0.5 * 3_600_000, a.start + 3_600_000, a.start + 1.5 * 3_600_000, a.end]) if (k > t0 && k < t1) samples.push(k);
    }
    const ms = samples.map(m);
    const o = b.o * ms[0], c = b.c * ms[1];
    return { t: b.t, o, c, h: Math.max(b.h * Math.max(...ms), o, c), l: Math.min(b.l * Math.min(...ms), o, c), v: b.v };
  }

  setMid(px: number): void {
    this.px = px;
    if (this.frozen && !(this.frozen.px > 0)) this.frozen.px = px;
  }
  pushBar(b: Bar): void {
    this.bars.push(b);
    if (this.bars.length > 2 * HISTORY_CAP) this.bars.splice(0, this.bars.length - HISTORY_CAP);
  }
  setFunding(rateHourly: number): number {
    this.funding = this.overlay().fundingHourly ?? rateHourly;
    return this.funding;
  }
  /** Frozen before the first price exists, the oracle holds the first price it sees. */
  freezeOracle(): void {
    this.frozen = { px: this.px, usdc: this.overlay().usdcPx };
  }
  unfreezeOracle(): void {
    this.frozen = undefined;
  }

  // ---------- MarketView ----------
  now(): number {
    return this.clock.now();
  }
  markets(): string[] {
    return [this.market];
  }
  last(market: string): Bar | undefined {
    return market === this.market ? this.bars[this.bars.length - 1] : undefined;
  }
  history(market: string, n: number): Bar[] {
    return market === this.market && n > 0 ? this.bars.slice(-n) : [];
  }
  mid(market: string): number {
    if (market !== this.market || !(this.px > 0)) throw new Error(`no simulated price for ${market}`);
    return this.px;
  }
  fundingRateHourly(market: string): number {
    return market === this.market ? this.funding : 0;
  }
  halfSpreadBps(market: string): number {
    return market === this.market ? this.halfSpread * this.overlay().spreadMult : Number.NaN;
  }

  // ---------- venue helpers ----------
  /** True USD value of one unit of an asset, for marking. */
  price(asset: string): number {
    if (isStable(asset)) return this.overlay().usdcPx;
    return this.mid(baseOf(asset));
  }
  /** The harness oracle (Chainlink-like). While stale it repeats the last value it saw. */
  oracle(asset: string): { px: number; stale: boolean } {
    const px = this.price(asset);
    const f = this.frozen;
    return f ? { px: isStable(asset) ? f.usdc : f.px, stale: true } : { px, stale: false };
  }
  /** What the lending protocol prices collateral at: its oracle, including a CAPO-style offset. */
  lendingOracle(asset: string, marketPx = this.px): { px: number; stale: boolean } {
    const o = this.oracle(asset);
    if (o.stale || isStable(asset)) return o;
    if (baseOf(asset) !== this.market) throw new Error(`no simulated price for ${asset}`);
    return { px: marketPx * this.overlay().lendingOracleMult, stale: false };
  }
  oracleStale(): boolean {
    return this.frozen !== undefined;
  }
  depthUsd(market: string): number {
    return (BOOK_DEPTH_USD[market] ?? 1e6) * this.overlay().depthMult;
  }
  /** Annualised realised vol from recent closes; 60% until there is enough history. */
  volAnn(n = 24): number {
    const b = this.bars.slice(-n - 1);
    if (b.length < 4) return 0.6;
    const r: number[] = [];
    for (let i = 1; i < b.length; i++) r.push(Math.log(b[i].c / b[i - 1].c));
    const mean = r.reduce((s, x) => s + x, 0) / r.length;
    const v = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
    return Math.sqrt(v * (YEAR_MS / this.intervalMs));
  }
  dailyVolumeUsd(): number {
    const b = this.bars.slice(-24);
    const perBar = b.length ? b.reduce((s, x) => s + x.v * x.c, 0) / b.length : 0;
    const daily = perBar * (86_400_000 / this.intervalMs);
    return (daily > 0 ? daily : FALLBACK_DAILY_VOLUME_USD) * this.overlay().depthMult;
  }
}
