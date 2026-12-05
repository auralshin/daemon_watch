import assert from "node:assert/strict";
import test from "node:test";
import type { MandateView, VenueInfo } from "../api/types.ts";
import { blockOf, enforcedAt, venueName } from "./venues.ts";

const info = (id: string, label: string): VenueInfo => ({ id, kind: "lending", label, env: "live", types: [] });

test("venueName drops a trailing parenthetical unless another venue shares the short name", () => {
  const one = [info("hyperliquid", "Hyperliquid (paper, mainnet data)")];
  assert.equal(venueName(one, "hyperliquid"), "Hyperliquid");
  const two = [info("compound-usdc", "Compound v3 (USDC)"), info("compound-weth", "Compound v3 (WETH)"), info("aave-v3", "Aave v3 Core")];
  assert.deepEqual(two.map((v) => venueName(two, v.id)), ["Compound v3 (USDC)", "Compound v3 (WETH)", "Aave v3 Core"]);
  assert.equal(venueName(two, "gone"), "gone");
});

test("blockOf types a block only when it carries its kind's standard limits", () => {
  const m = {
    venues: {
      "compound-v3": { limits: { supply: ["WETH"], borrow: ["USDC"], min_health_factor: 1.5, max_borrow_usd: 1000, max_trade_usd: 500 }, used: {} },
      custom: { limits: { supply: ["WETH"], ltv: 0.5 }, used: {} },
    },
  } as Pick<MandateView, "venues">;
  assert.equal(blockOf(m, "compound-v3", "lending")?.limits.min_health_factor, 1.5);
  assert.equal(blockOf(m, "compound-v3", "perp"), undefined);
  assert.equal(blockOf(m, "custom", "lending"), undefined);
  assert.equal(blockOf(m, "constructor", "lending"), undefined);
});

test("enforcedAt keeps the kit default for plugin venues", () => {
  assert.deepEqual(enforcedAt("aave-v3", "hf", ["gate 4"]), ["gate 4", "gate 6", "HealthFactorCheck"]);
  assert.deepEqual(enforcedAt("compound-v3", "hf", ["gate 4", "gate 6"]), ["gate 4", "gate 6"]);
  assert.deepEqual(enforcedAt("constructor", "hf", ["gate 4"]), ["gate 4"]);
});
