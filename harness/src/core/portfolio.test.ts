import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computePortfolio, createPortfolio } from "./portfolio.ts";
import { loadMandate } from "./mandate.ts";
import type { Position, VenueAdapter, VenueId, VenueSnapshot } from "./types.ts";

const { mandate } = loadMandate(new URL("../../mandate.json", import.meta.url));
const T0 = Date.parse("2026-12-05T00:00:00Z");
const pos = (venue: VenueId, kind: Position["kind"], asset: string, usd: number, detail: Position["detail"] = {}): Position => ({ venue, kind, label: asset, asset, usd, detail });

const spot: VenueSnapshot = {
  venue: "uniswap-v4", env: "live", label: "spot",
  positions: [pos("uniswap-v4", "spot", "USDC", 50_000), pos("uniswap-v4", "spot", "WETH", 16_000)],
};
const lending: VenueSnapshot = {
  venue: "aave-v3", env: "live", label: "aave", healthFactor: 2, equityUsd: 6_000,
  positions: [pos("aave-v3", "lending", "WETH", 10_000), pos("aave-v3", "lending", "USDC", -4_000)],
};
const perp: VenueSnapshot = {
  venue: "hyperliquid", env: "paper", label: "hl", equityUsd: 3_000, leverage: 2, liquidationDistancePct: 15,
  positions: [pos("hyperliquid", "perp", "ETH", -6_000)],
};

describe("computePortfolio", () => {
  const pf = computePortfolio([spot, lending, perp], [], mandate, T0);

  it("sums venue equity for NAV and never adds perp notional", () => {
    assert.equal(pf.navUsd, 66_000 + 6_000 + 3_000);
  });

  it("nets WETH with ETH across venues and leaves stablecoins out of gross exposure", () => {
    const eth = pf.exposure.find((r) => r.asset === "ETH")!;
    assert.deepEqual({ ...eth }, { asset: "ETH", spotUsd: 16_000, lendingUsd: 10_000, perpUsd: -6_000, lpUsd: 0, netUsd: 20_000 });
    assert.equal(pf.grossExposureUsd, 16_000 + 10_000 + 6_000);
    assert.equal(pf.exposure.find((r) => r.asset === "USDC")?.netUsd, 46_000);
  });

  it("takes the nearest liquidation from each venue's own numbers", () => {
    assert.equal(pf.risk.minHealthFactor, 2);
    assert.equal(pf.risk.nearestLiquidationPct, 15);
    const lendOnly = computePortfolio([lending], [], mandate, T0);
    assert.equal(lendOnly.risk.nearestLiquidationPct, 50);
  });

  it("reports no health factor when there is no debt", () => {
    const noDebt = computePortfolio([{ ...lending, healthFactor: Number.POSITIVE_INFINITY }], [], mandate, T0);
    assert.equal(noDebt.risk.minHealthFactor, null);
    assert.equal(noDebt.risk.nearestLiquidationPct, null);
  });

  it("books LP positions in their own column", () => {
    const lp = computePortfolio([{ ...spot, positions: [pos("uniswap-v4", "spot", "WETH", 1_000, { lp: true })] }], [], mandate, T0);
    assert.equal(lp.exposure[0].lpUsd, 1_000);
    assert.equal(lp.exposure[0].spotUsd, 0);
  });

  it("trips the breaker at the mandate's 24h drawdown and warns from 75% of it", () => {
    const at = (nav: number, history = [{ t: T0 - 3_600_000, nav: 100_000 }]) =>
      computePortfolio([{ ...spot, positions: [], equityUsd: nav }], history, mandate, T0).risk;
    assert.equal(at(98_600).breaker, "ok");
    assert.equal(at(98_400).breaker, "warn");
    assert.equal(at(98_000).breaker, "tripped");
    assert.ok(Math.abs(at(98_000).drawdown24hPct - 2) < 1e-9);
    assert.equal(at(98_000, [{ t: T0 - 86_400_001, nav: 100_000 }]).breaker, "ok", "peaks older than 24h are ignored");
  });

  it("treats a NaN, infinite or negative number as a venue error, never as zero", () => {
    const bad: [string, VenueSnapshot][] = [
      ["positions[0].usd", { ...perp, positions: [pos("hyperliquid", "perp", "ETH", Number.NaN)] }],
      ["positions[0].usd", { ...spot, positions: [pos("uniswap-v4", "spot", "WETH", Number.POSITIVE_INFINITY)] }],
      ["equityUsd", { ...perp, equityUsd: Number.NaN }],
      ["healthFactor", { ...lending, healthFactor: Number.NaN }],
      ["healthFactor", { ...lending, healthFactor: -1 }],
      ["leverage", { ...perp, leverage: Number.NaN }],
      ["liquidationDistancePct", { ...perp, liquidationDistancePct: -3 }],
    ];
    for (const [field, snap] of bad) {
      const r = computePortfolio([lending, snap], [], mandate, T0);
      assert.equal(r.venues[1].error, `${snap.venue} reported an invalid ${field}`, field);
      assert.equal(r.grossExposureUsd, 10_000, field);
    }
    assert.equal(computePortfolio([{ ...lending, healthFactor: Number.POSITIVE_INFINITY }], [], mandate, T0).venues[0].error, undefined);
  });

  it("trips the breaker when the drawdown is not a number", () => {
    const huge = (venue: string) => ({ ...spot, venue, positions: [], equityUsd: 1.7e308 });
    assert.equal(computePortfolio([huge("a1"), huge("a2")], [], mandate, T0).risk.breaker, "tripped");
  });

  it("does not read a missing venue as a loss", () => {
    const down = computePortfolio([spot, { ...perp, positions: [], equityUsd: undefined, error: "timeout" }], [{ t: T0 - 1, nav: 69_000 }], mandate, T0);
    assert.equal(down.navUsd, 66_000);
    assert.equal(down.risk.breaker, "ok");
  });
});

describe("createPortfolio", () => {
  function fake(snap: () => VenueSnapshot) {
    let calls = 0;
    const a = { id: snap().venue, env: "live", label: "fake", snapshot: async () => (calls++, snap()) } as unknown as VenueAdapter;
    return { a, calls: () => calls };
  }

  it("serves concurrent callers from one snapshot round and refreshes after the TTL", async () => {
    let t = T0;
    const f = fake(() => spot);
    const live = createPortfolio({ adapters: { "uniswap-v4": f.a }, mandate, clock: { now: () => t }, ttlMs: 1000 });
    await Promise.all([live.get(), live.get(), live.get()]);
    assert.equal(f.calls(), 1);
    t += 1000;
    await live.get();
    assert.equal(f.calls(), 2);
    live.invalidate();
    await live.get();
    assert.equal(f.calls(), 3);
  });

  it("fails closed for risk when a venue is down, and keeps it out of the NAV history", async () => {
    let t = T0;
    let broken = false;
    const f = fake(() => (broken ? { ...perp, positions: [], error: "HL timeout" } : perp));
    const live = createPortfolio({ adapters: { hyperliquid: f.a }, mandate, clock: { now: () => t }, ttlMs: 0, sampleEveryMs: 60_000 });
    await live.forRisk();
    assert.equal(live.history().length, 1);
    broken = true;
    t += 120_000;
    await assert.rejects(live.forRisk(), /portfolio incomplete: hyperliquid: HL timeout/);
    assert.equal((await live.get()).venues[0].error, "HL timeout");
    assert.equal(live.history().length, 1);
  });

  it("samples NAV at most once per interval and drops samples older than a day", async () => {
    let t = T0;
    const live = createPortfolio({ adapters: { "uniswap-v4": fake(() => spot).a }, mandate, clock: { now: () => t }, ttlMs: 0, sampleEveryMs: 60_000 });
    await live.get();
    t += 30_000;
    await live.get();
    assert.equal(live.history().length, 1);
    t += 30_000;
    await live.get();
    assert.equal(live.history().length, 2);
    t += 86_400_001;
    await live.get();
    assert.deepEqual(live.history().map((s) => s.t), [t]);
  });

  it("fails closed for risk on a NaN snapshot and never stores a non-finite NAV", async () => {
    const nanSize = createPortfolio({ adapters: { hyperliquid: fake(() => ({ ...perp, positions: [pos("hyperliquid", "perp", "ETH", Number.NaN)] })).a }, mandate, clock: { now: () => T0 }, ttlMs: 0 });
    await assert.rejects(nanSize.forRisk(), /hyperliquid reported an invalid positions\[0\]\.usd/);
    assert.equal(nanSize.history().length, 0);
    const huge = (venue: string) => fake(() => ({ ...spot, venue, positions: [], equityUsd: 1.7e308 })).a;
    const overflow = createPortfolio({ adapters: { a1: huge("a1"), a2: huge("a2") }, mandate, clock: { now: () => T0 }, ttlMs: 0 });
    assert.equal((await overflow.forRisk()).risk.breaker, "tripped");
    assert.equal(overflow.history().length, 0);
  });

  it("keeps the 24h drawdown peak across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "core-nav-"));
    let t = T0;
    let nav = 100_000;
    const boot = () => createPortfolio({ adapters: { "uniswap-v4": fake(() => ({ ...spot, positions: [], equityUsd: nav })).a }, mandate, clock: { now: () => t }, ttlMs: 0, dataDir: dir });
    await boot().get();
    nav = 97_000;
    t += 3_600_000;
    const restarted = boot();
    assert.equal(restarted.history()[0].nav, 100_000);
    assert.equal((await restarted.get()).risk.breaker, "tripped");
    t += 86_400_000;
    assert.deepEqual(boot().history().map((s) => s.nav), [97_000], "samples older than a day are pruned at load");
    assert.equal(readFileSync(join(dir, "nav.jsonl"), "utf8"), `${JSON.stringify({ t: T0 + 3_600_000, nav: 97_000 })}\n`);
  });

  it("keeps serving the portfolio when the NAV log cannot be written, but fails closed for risk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "core-nav-"));
    const live = createPortfolio({ adapters: { "uniswap-v4": fake(() => spot).a }, mandate, clock: { now: () => T0 }, ttlMs: 0, dataDir: join(dir, "data") });
    rmSync(dir, { recursive: true });
    assert.equal((await live.get()).navUsd, 66_000);
    await assert.rejects(live.forRisk(), /NAV log could not be written/);
  });

  it("refuses to start on a damaged NAV log", () => {
    const dir = mkdtempSync(join(tmpdir(), "core-nav-"));
    writeFileSync(join(dir, "nav.jsonl"), `{"t":1,"nav":"lots"}\n{"t":2,"nav":1}\n`);
    assert.throws(() => createPortfolio({ adapters: {}, mandate, clock: { now: () => T0 }, dataDir: dir }), /nav\.jsonl line 1 is not a valid record/);
  });

  it("turns a hanging snapshot into a venue error", async () => {
    const hang = { id: "hyperliquid", env: "paper", label: "hl", snapshot: () => new Promise(() => undefined) } as unknown as VenueAdapter;
    const live = createPortfolio({ adapters: { hyperliquid: hang }, mandate, clock: { now: () => T0 }, snapshotTimeoutMs: 20 });
    assert.match((await live.get()).venues[0].error ?? "", /no snapshot within 20 ms/);
  });
});
