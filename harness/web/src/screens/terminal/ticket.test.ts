import assert from "node:assert/strict";
import test from "node:test";
import type { VenueInfo } from "../../api/types.ts";
import { EMPTY_DRAFT, actionKey, actionLabel, applyNearest, estimateUsd, heldApprovalId, missingField, nudgePrice, parseCommand, pxDp, resolveVenues, tabTitle, toAction, type Draft } from "./ticket.ts";

const d = (p: Partial<Draft>): Draft => ({ ...EMPTY_DRAFT, spotVenue: "uniswap-v4", lendVenue: "aave-v3", perpVenue: "hyperliquid", ...p });
const LENDING = ["supply", "withdraw", "borrow", "repay", "collateral"] as const;
const venue = (id: string, kind: VenueInfo["kind"], types: VenueInfo["types"] = kind === "perp" ? ["order", "cancel", "leverage"] : kind === "spot" ? ["swap"] : LENDING): VenueInfo => ({ id, kind, label: id, env: "paper", types });
const BUILTINS = [venue("uniswap-v4", "spot"), venue("aave-v3", "lending"), venue("aave-v4", "lending"), venue("hyperliquid", "perp")];

test("toAction builds each venue's strict shape and omits empty optionals", () => {
  assert.deepEqual(toAction(d({ tab: "spot", amountIn: " 1500 " })), { venue: "uniswap-v4", type: "swap", tokenIn: "USDC", tokenOut: "WETH", amountIn: "1500" });
  assert.deepEqual(toAction(d({ tab: "lend", lendVenue: "aave-v4", lendType: "repay", asset: "USDC", amount: "max" })), { venue: "aave-v4", type: "repay", asset: "USDC", amount: "max" });
  assert.deepEqual(toAction(d({ tab: "lend", lendType: "collateral", asset: "WETH", enabled: false, amount: "" })), { venue: "aave-v3", type: "collateral", asset: "WETH", amount: "0", enabled: false });
  assert.deepEqual(toAction(d({ size: "0.5", orderType: "ioc", price: "3000" })), { venue: "hyperliquid", type: "order", market: "ETH", side: "buy", size: "0.5", orderType: "ioc" });
  assert.deepEqual(toAction(d({ size: "0.5", orderType: "alo", price: "3000", reduceOnly: true, side: "sell", rationale: " trim " })), {
    venue: "hyperliquid", type: "order", market: "ETH", side: "sell", size: "0.5", orderType: "alo", price: "3000", reduceOnly: true, rationale: "trim",
  });
  assert.deepEqual(toAction(d({ perpMode: "leverage", leverage: 2.9 })), { venue: "hyperliquid", type: "leverage", market: "ETH", leverage: 2 });
  assert.deepEqual(toAction(d({ perpMode: "cancel", cloid: "0x0123456789abcdef0123456789abcdef" })), { venue: "hyperliquid", type: "cancel", market: "ETH", cloid: "0x0123456789abcdef0123456789abcdef" });
});

test("toAction is null while a required field is empty, so nothing is previewed", () => {
  assert.equal(toAction(d({ tab: "spot", amountIn: "  " })), null);
  assert.equal(toAction(d({ tab: "lend", amount: "" })), null);
  assert.equal(toAction(d({ size: "1", orderType: "limit", price: "" })), null);
  assert.equal(toAction(d({ size: "" })), null);
  assert.equal(toAction(d({ perpMode: "cancel", cloid: "" })), null);
});

test("typos are kept as typed so gate 1 can name them", () => {
  assert.equal((toAction(d({ tab: "spot", amountIn: "1.2.3" })) as { amountIn: string }).amountIn, "1.2.3");
});

test("actionKey changes with any field and is empty for no action", () => {
  assert.equal(actionKey(null), "");
  assert.notEqual(actionKey(toAction(d({ size: "1", orderType: "limit", price: "3000" }))), actionKey(toAction(d({ size: "1", orderType: "limit", price: "3001" }))));
});

test("heldApprovalId reuses the approval only for the same held action", () => {
  const key = actionKey(toAction(d({ size: "2.75", orderType: "limit", price: "1640" })));
  const held = { key, result: { status: "needs-approval" as const, approvalId: "96281d2283f9" } };
  assert.equal(heldApprovalId(held, key), "96281d2283f9");
  assert.equal(heldApprovalId(held, actionKey(toAction(d({ size: "2.75", orderType: "limit", price: "1641" })))), undefined);
  assert.equal(heldApprovalId({ key, result: { status: "executed" as const } }, key), undefined);
  assert.equal(heldApprovalId(null, key), undefined);
});

test("applyNearest takes every field-shaped suggestion", () => {
  assert.equal(applyNearest(d({ tab: "spot", amountIn: "20000" }), "amountIn 4999.999999 USDC would pass the size check")?.amountIn, "4999.999999");
  assert.equal(applyNearest(d({ tab: "lend", amount: "6" }), "4.9995")?.amount, "4.9995");
  assert.equal(applyNearest(d({ size: "9" }), "size 0.12")?.size, "0.12");
  assert.deepEqual(pick(applyNearest(d({ perpMode: "leverage", leverage: 10 }), "3x")), { perpMode: "leverage", leverage: 3 });
  assert.deepEqual(pick(applyNearest(d({ size: "1" }), "set leverage to 3x first")), { perpMode: "leverage", leverage: 3 });
});

test("applyNearest refuses text no field can take, or a suggestion for another tab or token", () => {
  for (const s of ["allowed pairs: USDC/WETH", "ETH, BTC", "lower leverage or size", "size 0"]) assert.equal(applyNearest(d({ size: "1" }), s), null, s);
  assert.equal(applyNearest(d({ tab: "spot", tokenIn: "WETH" }), "amountIn 1 USDC would pass the size check"), null);
  assert.equal(applyNearest(d({ tab: "spot" }), "4.9995"), null);
  assert.equal(applyNearest(d({ tab: "lend", lendType: "collateral" }), "1"), null);
});

const pick = (x: Draft | null) => (x ? { perpMode: x.perpMode, leverage: x.leverage } : null);

test("actionLabel states the action", () => {
  assert.equal(actionLabel(toAction(d({ size: "0.5" }))!), "Buy 0.5 ETH market");
  assert.equal(actionLabel(toAction(d({ tab: "spot", amountIn: "1500" }))!), "Swap 1,500 USDC → WETH");
  assert.equal(actionLabel(toAction(d({ tab: "lend", amount: "1" }))!, (id) => (id === "aave-v3" ? "Aave v3" : id)), "Supply 1 WETH · Aave v3");
  assert.equal(actionLabel(toAction(d({ tab: "lend", lendVenue: "compound-v3", amount: "1" }))!), "Supply 1 WETH · compound-v3");
});

test("resolveVenues points every tab at an installed venue of its kind and keeps a valid choice", () => {
  const r = resolveVenues(EMPTY_DRAFT, BUILTINS);
  assert.deepEqual([r.tab, r.spotVenue, r.lendVenue, r.perpVenue], ["perp", "uniswap-v4", "aave-v3", "hyperliquid"]);
  assert.equal(resolveVenues({ ...EMPTY_DRAFT, lendVenue: "aave-v4" }, BUILTINS).lendVenue, "aave-v4");
  assert.equal(resolveVenues({ ...EMPTY_DRAFT, lendVenue: "compound-v3" }, BUILTINS).lendVenue, "aave-v3");
  assert.equal(toAction({ ...EMPTY_DRAFT, size: "1" }), null);
});

test("resolveVenues serves a plugin venue and moves off a tab whose kind is not installed", () => {
  const only = resolveVenues({ ...EMPTY_DRAFT, size: "1", amount: "2" }, [venue("compound-v3", "lending")]);
  assert.deepEqual([only.tab, only.lendVenue, only.perpVenue], ["lend", "compound-v3", ""]);
  assert.deepEqual(toAction(only), { venue: "compound-v3", type: "supply", asset: "WETH", amount: "2" });
  const perp = resolveVenues({ ...EMPTY_DRAFT, size: "0.5" }, [venue("dydx-v4", "perp")]);
  assert.deepEqual(toAction(perp), { venue: "dydx-v4", type: "order", market: "ETH", side: "buy", size: "0.5", orderType: "ioc" });
});

test("tabTitle names one venue, the shared words of several, or a count", () => {
  assert.equal(tabTitle("perp", ["Hyperliquid"]), "Perp · Hyperliquid");
  assert.equal(tabTitle("lend", ["Aave v3 Core", "Aave v4 Main Spoke"]), "Lend · Aave");
  assert.equal(tabTitle("lend", ["Compound v3", "Aave v3 Core"]), "Lend · 2 venues");
  assert.equal(tabTitle("spot", []), "Spot");
});

test("resolveVenues keeps the action within what the venue takes", () => {
  const v = [venue("perp-x", "perp", ["order", "cancel"]), venue("lend-x", "lending", ["supply", "withdraw"])];
  const r = resolveVenues({ ...EMPTY_DRAFT, perpMode: "leverage", lendType: "borrow" }, v);
  assert.deepEqual([r.perpMode, r.lendType], ["order", "supply"]);
});

test("estimateUsd uses reference prices and the limit price", () => {
  const px = (s: string) => (s === "WETH" ? 3000 : null);
  assert.equal(estimateUsd(d({ tab: "spot", tokenIn: "WETH", amountIn: "2" }), px, null), 6000);
  assert.equal(estimateUsd(d({ tab: "spot", amountIn: "1500" }), px, null), 1500);
  assert.equal(estimateUsd(d({ size: "2", orderType: "limit", price: "2500" }), px, 3000), 5000);
  assert.equal(estimateUsd(d({ size: "2", orderType: "ioc" }), px, 3000), 6000);
  assert.equal(estimateUsd(d({ tab: "lend", asset: "WBTC", amount: "1" }), px, null), null);
});

test("parseCommand prefills only well-formed commands", () => {
  assert.deepEqual(parseCommand("buy 0.5 eth")?.patch, { tab: "perp", perpMode: "order", side: "buy", size: "0.5", market: "ETH", orderType: "ioc", price: "", reduceOnly: false });
  assert.equal(parseCommand("short 1 BTC @ 90000")?.patch.orderType, "limit");
  assert.equal(parseCommand("short 1 BTC @ 90000")?.patch.side, "sell");
  assert.deepEqual(parseCommand("swap 1500 usdc to weth")?.patch, { tab: "spot", spotType: "swap", amountIn: "1500", tokenIn: "USDC", tokenOut: "WETH" });
  assert.deepEqual(parseCommand("repay max usdc on aave v4")?.patch, { tab: "lend", lendType: "repay", amount: "max", asset: "USDC", lendVenue: "aave-v4" });
  for (const q of ["buy", "buy -1 ETH", "pause agent", "buy 1e3 ETH"]) assert.equal(parseCommand(q), null, q);
});

test("nudgePrice moves one tick under the 5-significant-figure rule", () => {
  assert.equal(nudgePrice("3000.1", 1, 4), "3000.2");
  assert.equal(nudgePrice("3000.1", -1, 4), "3000");
  assert.equal(nudgePrice("95000", 1, 5), "95001");
  assert.equal(nudgePrice("1.2345", 1, 0), "1.2346");
  assert.equal(nudgePrice("abc", 1, 4), null);
});

test("LP tickets build the strict lp shape from the mandate pair, range and USD size", () => {
  const lp = d({ tab: "spot", spotType: "lp-add", lpPair: "USDC/WETH", lowerPx: " 1500 ", upperPx: "2000", amountUsd: "1000" });
  assert.deepEqual(toAction(lp), { venue: "uniswap-v4", type: "lp-add", pair: ["USDC", "WETH"], lowerPx: "1500", upperPx: "2000", amountUsd: "1000" });
  assert.equal(toAction({ ...lp, spotType: "lp-remove" })?.type, "lp-remove");
  for (const p of [{ lpPair: "" }, { lpPair: "USDC" }, { lpPair: "A/B/C" }, { lowerPx: "" }, { upperPx: " " }, { amountUsd: "" }]) assert.equal(toAction({ ...lp, ...p }), null);
  assert.equal(actionLabel(toAction(lp)!), "Add $1,000 liquidity · USDC/WETH 1,500–2,000");
  assert.equal(estimateUsd(lp, () => null, null), 1000);
});

test("resolveVenues offers LP only where the spot venue lists it", () => {
  const lpVenue = venue("uniswap-v4", "spot", ["swap", "lp-add", "lp-remove"]);
  assert.equal(resolveVenues({ ...EMPTY_DRAFT, spotType: "lp-add" }, [lpVenue]).spotType, "lp-add");
  assert.equal(resolveVenues({ ...EMPTY_DRAFT, spotType: "lp-add" }, [venue("uniswap-v4", "spot")]).spotType, "swap");
});

test("missingField names the first empty field, and is null exactly when there is an action to check", () => {
  const lp = { tab: "spot", spotType: "lp-add", lpPair: "USDC/WETH", lowerPx: "1500", upperPx: "2000", amountUsd: "1000" } as const;
  const cases: [Partial<Draft>, string | null][] = [
    [{}, "Enter a size"],
    [{ size: " " }, "Enter a size"],
    [{ size: "1", orderType: "limit" }, "Enter a limit price"],
    [{ size: "1", orderType: "limit", price: "3000" }, null],
    [{ size: "1" }, null],
    [{ perpMode: "cancel" }, "Choose an order to cancel"],
    [{ perpMode: "cancel", cloid: "0x0123456789abcdef0123456789abcdef" }, null],
    [{ perpMode: "leverage" }, null],
    [{ size: "1", perpVenue: "" }, "Waiting for a venue"],
    [{ tab: "spot" }, "Enter an amount"],
    [{ tab: "spot", amountIn: "1500" }, null],
    [{ ...lp, lpPair: "USDC" }, "Pick a pair"],
    [{ ...lp, upperPx: "" }, "Enter a price range"],
    [{ ...lp, amountUsd: "" }, "Enter an amount"],
    [lp, null],
    [{ tab: "lend" }, "Enter an amount"],
    [{ tab: "lend", amount: "max" }, null],
    [{ tab: "lend", lendType: "collateral" }, null],
    [{ tab: "lend", amount: "1", lendVenue: "" }, "Waiting for a venue"],
  ];
  for (const [p, want] of cases) {
    assert.equal(missingField(d(p)), want, JSON.stringify(p));
    assert.equal(toAction(d(p)) === null, want !== null, JSON.stringify(p));
  }
});

test("pxDp fixes a price's decimals per market: a perp's own depth, else cents, or six places under a dollar", () => {
  assert.equal(pxDp(1392.8, 4), 2, "ETH");
  assert.equal(pxDp(95000, 5), 1, "BTC");
  assert.equal(pxDp(0.0812, 0), 6, "a sub-dollar perp");
  assert.equal(pxDp(1644.13), 2);
  assert.equal(pxDp(0.999883), 6);
  assert.equal(pxDp(null), 2);
});
