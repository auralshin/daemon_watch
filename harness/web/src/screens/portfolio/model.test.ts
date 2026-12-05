import { test } from "node:test";
import assert from "node:assert/strict";
import type { Portfolio, VenueInfo, VenueSnapshot } from "../../api/types.ts";
import { exposureBars, floorTone, kpis, parseLending, parsePerps, parseSpot, pushSample, pxDecimals, riskView, twoSided } from "./model.ts";

const aave = (over: Partial<VenueSnapshot> = {}): VenueSnapshot => ({
  venue: "aave-v3",
  env: "live",
  label: "Aave v3",
  positions: [
    { venue: "aave-v3", kind: "lending", label: "WETH supplied", asset: "ETH", usd: 30_000, detail: { amount: "10.000000000000000001", priceUsd: 3000, collateral: true } },
    { venue: "aave-v3", kind: "lending", label: "USDC debt", asset: "USDC", usd: -10_000, detail: { amount: "10000", priceUsd: 1, collateral: false } },
  ],
  healthFactor: 2.5,
  ...over,
});

test("lending splits supplies and debt by sign and keeps decimal strings exact", () => {
  const v = parseLending(aave());
  assert.equal(v.supplies[0].symbol, "WETH");
  assert.equal(v.supplies[0].amount, "10.000000000000000001");
  assert.equal(v.borrows[0].usd, 10_000);
  assert.equal(v.debtUsd, 10_000);
  assert.equal(v.healthFactor, 2.5);
  assert.ok(Math.abs(v.liqDropPct! - 60) < 1e-9);
});

test("no debt reads as infinite HF whether it arrives as null, max uint or a finite value", () => {
  const noDebt = aave({ positions: aave().positions.slice(0, 1) });
  for (const hf of [null, 1.157920892373162e59, 3]) {
    const v = parseLending({ ...noDebt, healthFactor: hf as unknown as number });
    assert.equal(v.healthFactor, Infinity);
    assert.equal(v.liqDropPct, null);
  }
});

test("perp liquidation distance is unknown, not 100%, when the liquidation price is missing", () => {
  const s: VenueSnapshot = {
    venue: "hyperliquid",
    env: "paper",
    label: "HL",
    positions: [
      { venue: "hyperliquid", kind: "perp", label: "ETH-PERP short", asset: "ETH", usd: -6000, detail: { size: -2, entryPx: 3100, markPx: 3000, liquidationPx: 3600, leverage: 3, fundingUsd: -1.25 } },
      { venue: "hyperliquid", kind: "perp", label: "BTC-PERP long", asset: "BTC", usd: 1000, detail: { size: 0.01, markPx: 100_000, liquidationPx: "none" } },
    ],
  };
  const [eth, btc] = parsePerps(s);
  assert.equal(eth.side, "short");
  assert.ok(Math.abs(eth.liqDistancePct! - 20) < 1e-9);
  assert.equal(eth.fundingUsd, -1.25);
  assert.equal(btc.liqPx, null);
  assert.equal(btc.liqDistancePct, null);
  assert.equal(btc.upnlUsd, null);
});

test("spot rows carry share of NAV and drop LP positions", () => {
  const s: VenueSnapshot = {
    venue: "uniswap-v4",
    env: "live",
    label: "Uni",
    positions: [
      { venue: "uniswap-v4", kind: "spot", label: "USDC", asset: "USDC", usd: 2500, detail: { qty: "2500.5", token: "0x" } },
      { venue: "uniswap-v4", kind: "spot", label: "LP", asset: "ETH", usd: 100, detail: { lp: true } },
    ],
  };
  const rows = parseSpot(s, 10_000);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].qty, "2500.5");
  assert.equal(rows[0].navShare, 25);
});

test("exposure bars share one scale and the widest side fills its half", () => {
  const bars = exposureBars([
    { asset: "ETH", spotUsd: 1000, lendingUsd: 3000, perpUsd: -6000, lpUsd: 0, netUsd: -2000 },
    { asset: "USDC", spotUsd: 500, lendingUsd: -1000, perpUsd: 0, lpUsd: 0, netUsd: -500 },
  ]);
  const eth = bars[0];
  assert.equal(eth.short[0].width, 100);
  assert.deepEqual(eth.long.map((s) => s.kind), ["spot", "lending"]);
  assert.ok(Math.abs(eth.long[0].width - 100 / 6) < 1e-9 && Math.abs(eth.long[1].width - 50) < 1e-9);
  assert.ok(Math.abs(eth.netAt - -100 / 3) < 1e-9);
  assert.equal(bars[1].stable, true);
  assert.deepEqual(exposureBars([{ asset: "X", spotUsd: 0, lendingUsd: 0, perpUsd: 0, lpUsd: 0, netUsd: 0 }])[0].netAt, 0);
});

const pf = (over: Partial<Portfolio> = {}): Portfolio => ({
  asOf: 1000,
  navUsd: 20_000,
  grossExposureUsd: 30_000,
  venues: [aave()],
  exposure: [
    { asset: "ETH", spotUsd: 0, lendingUsd: 30_000, perpUsd: -6000, lpUsd: 0, netUsd: 24_000 },
    { asset: "USDC", spotUsd: 0, lendingUsd: -10_000, perpUsd: 0, lpUsd: 0, netUsd: -10_000 },
  ],
  risk: { minHealthFactor: 2.5, nearestLiquidationPct: 18, drawdown24hPct: 0.4, breaker: "ok" },
  ...over,
});

test("kpis net only directional assets and flag errored venues", () => {
  const k = kpis(pf({ venues: [aave(), { ...aave(), venue: "aave-v4", error: "rpc down" }] }));
  assert.equal(k.netDirectionalUsd, 24_000);
  assert.equal(k.netPctNav, 120);
  assert.equal(k.grossLeverage, 1.5);
  assert.equal(k.venuesUp, 1);
  assert.equal(k.partial[0].venue, "aave-v4");
});

const lendLimits = (min_health_factor: number) => ({ limits: { supply: ["WETH"], borrow: ["USDC"], min_health_factor, max_borrow_usd: 20_000, max_trade_usd: 10_000 }, used: {} });
const perpLimits = (min_liquidation_distance_pct: number) => ({ limits: { markets: ["ETH"], max_leverage: 3, max_notional_usd: 10_000, price_band_bps: 50, max_slippage_bps: 30, min_liquidation_distance_pct, max_open_orders: 10, max_book_depth_share: 0.1 }, used: {} });
const info = (id: string, kind: VenueInfo["kind"]): VenueInfo => ({ id, kind, label: id, env: "live", types: [] });

test("lowest HF is unknown when a lending venue errored, and infinite when there is no debt", () => {
  const m = { portfolio: { max_drawdown_24h_pct: 2, max_gross_exposure_usd: 150_000 }, venues: { "aave-v3": lendLimits(1.6), "aave-v4": lendLimits(1.8), hyperliquid: perpLimits(15) } } as never;
  const venues = [info("aave-v3", "lending"), info("aave-v4", "lending"), info("hyperliquid", "perp")];
  const errored = riskView(pf({ venues: [{ ...aave(), error: "timeout", healthFactor: undefined }] }), m, venues);
  assert.equal(errored.minHf, null);
  assert.equal(errored.hfUnknown, true);
  assert.equal(errored.liqPartial, true);
  assert.equal(riskView(pf(), m, venues).liqPartial, false);
  const none = riskView(pf({ risk: { minHealthFactor: null, nearestLiquidationPct: null, drawdown24hPct: 0, breaker: "ok" } }), m, venues);
  assert.equal(none.minHf, Infinity);
  assert.equal(none.hfFloor, 1.8);
  assert.equal(none.liqFloorPct, 15);
});

test("risk floors follow plugin venues by kind and skip blocks without the standard limits", () => {
  const m = { portfolio: { max_drawdown_24h_pct: 2, max_gross_exposure_usd: 150_000 }, venues: { "compound-v3": lendLimits(2.1), "dydx-v4": perpLimits(20), "odd-lend": { limits: { ltv: 0.5 }, used: {} } } } as never;
  const venues = [info("compound-v3", "lending"), info("dydx-v4", "perp"), info("odd-lend", "lending")];
  const r = riskView(pf({ venues: [{ ...aave(), venue: "compound-v3", error: "rpc" }] }), m, venues);
  assert.deepEqual([r.hfFloor, r.liqFloorPct, r.hfUnknown], [2.1, 20, true]);
  assert.equal(riskView(pf({ venues: [{ ...aave(), venue: "compound-v3", error: "rpc" }] }), m, []).hfUnknown, false);
});

test("floor tone: down below, warn within 25% above, up beyond", () => {
  assert.equal(floorTone(1.5, 1.6), "down");
  assert.equal(floorTone(1.9, 1.6), "warn");
  assert.equal(floorTone(Infinity, 1.6), "up");
  assert.equal(floorTone(null, 1.6), "neutral");
});

test("NAV samples skip partial portfolios, duplicates and out-of-order points, and cap the buffer", () => {
  let buf = pushSample([], pf());
  buf = pushSample(buf, pf());
  buf = pushSample(buf, pf({ asOf: 900 }));
  buf = pushSample(buf, pf({ asOf: 2000, venues: [{ ...aave(), error: "down" }] }));
  assert.deepEqual(buf, [{ t: 1000, v: 20_000 }]);
  for (let t = 2; t <= 5; t++) buf = pushSample(buf, pf({ asOf: t * 1000, navUsd: t }), 3);
  assert.deepEqual(buf.map((p) => p.t), [3000, 4000, 5000]);
});

test("bars are two-sided only when an asset is net short; a short leg alone keeps them one-sided", () => {
  const borrowed = exposureBars([
    { asset: "USDC", spotUsd: 47_300, lendingUsd: -300, perpUsd: 0, lpUsd: 0, netUsd: 47_000 },
    { asset: "ETH", spotUsd: 14_500, lendingUsd: 4900, perpUsd: 800, lpUsd: 0, netUsd: 20_200 },
  ]);
  assert.equal(borrowed[0].short.length, 1);
  assert.equal(twoSided(borrowed), false);
  assert.equal(twoSided(exposureBars([{ asset: "ETH", spotUsd: 1000, lendingUsd: 0, perpUsd: -6000, lpUsd: 0, netUsd: -5000 }])), true);
  assert.equal(twoSided([]), false);
});

test("a liquidation price at or below zero is out of reach, so it reads as unknown", () => {
  const s: VenueSnapshot = {
    venue: "hyperliquid",
    env: "paper",
    label: "HL",
    positions: [{ venue: "hyperliquid", kind: "perp", label: "ETH-PERP long", asset: "ETH", usd: 783, detail: { size: 0.6, entryPx: 1326.63, markPx: 1305.4, liquidationPx: -0.043893, leverage: 1 } }],
  };
  const [eth] = parsePerps(s);
  assert.equal(eth.liqPx, null);
  assert.equal(eth.liqDistancePct, null);
});

test("price decimals follow the entry price, so one market's prices line up and do not jitter", () => {
  assert.deepEqual([1326.63, 60_123, 1, 0.12, 0.0004, null].map(pxDecimals), [2, 2, 2, 4, 6, 2]);
});
