import { test } from "node:test";
import assert from "node:assert/strict";
import { explorerLink, fmtAge, fmtBps, fmtSince, fmtDecimal, fmtHash, fmtHf, fmtNum, fmtPct, fmtTime, fmtUnits, fmtUsd, fmtUsdPx, nearestWords, pnl, safeToCopy, splitHashes, tidyAmounts, truncateGraphemes, utilTone } from "./format.ts";

test("numbers and money", () => {
  assert.equal(fmtNum(1234.5, 2), "1,234.50");
  assert.equal(fmtNum(Number.NaN), "—");
  assert.equal(fmtUsd(-1234.5), "-$1,234.50");
  assert.equal(fmtUsd(12, { sign: true }), "+$12.00");
  assert.equal(fmtUsd(2_500_000, { compact: true }), "$2.5M");
  assert.equal(fmtUsd(0.5), "$0.5000");
  assert.equal(fmtBps(50), "50 bp");
  assert.equal(fmtPct(12.345, { sign: true }), "+12.35%");
});

test("pnl carries sign and arrow, not colour alone", () => {
  assert.deepEqual(pnl(5), { text: "+$5.00", dir: "up", arrow: "▲" });
  assert.deepEqual(pnl(-5), { text: "-$5.00", dir: "down", arrow: "▼" });
  assert.equal(pnl(0).dir, "flat");
  assert.equal(pnl(null).text, "—");
});

test("health factor with no debt shows infinity", () => {
  assert.equal(fmtHf(null), "∞");
  assert.equal(fmtHf(Infinity), "∞");
  assert.equal(fmtHf(-1), "∞");
  assert.equal(fmtHf(1.2345), "1.23");
});

test("decimal strings keep every digit and round half up", () => {
  assert.equal(fmtDecimal("1234567.891"), "1,234,567.891");
  assert.equal(fmtDecimal("59212.0"), "59,212.0");
  assert.equal(fmtDecimal("1.005", 2), "1.01");
  assert.equal(fmtDecimal("9.999", 2), "10.00");
  assert.equal(fmtDecimal("999.95", 1), "1,000.0");
  assert.equal(fmtDecimal("-0.004", 2), "0.00");
  assert.equal(fmtDecimal("12", 2), "12.00");
  assert.equal(fmtDecimal("abc"), "—");
  // A float would print 9007199254740993 as ...992.
  assert.equal(fmtDecimal("9007199254740993"), "9,007,199,254,740,993");
});

test("raw chain units format exactly", () => {
  assert.equal(fmtUnits("1500000", 6), "1.5");
  assert.equal(fmtUnits(123456789012345678901234n, 18), "123,456.789012345678901234");
  assert.equal(fmtUnits("-2500", 3), "-2.5");
  assert.equal(fmtUnits("1", 18, 4), "0.0000");
  assert.equal(fmtUnits("not a number", 6), "—");
});

test("time, age and hashes", () => {
  assert.equal(fmtTime(Date.UTC(2026, 10, 29, 3, 4, 5, 67)), "03:04:05.067");
  assert.equal(fmtTime("2026-11-29T23:59:59.999Z", false), "23:59:59");
  assert.equal(fmtAge(850), "850ms");
  assert.equal(fmtAge(4200), "4.2s");
  assert.equal(fmtAge(185_000), "3m 05s");
  assert.equal(fmtSince(10_000, 10_400), "0ms", "an event newer than the last clock tick is just now");
  assert.equal(fmtSince(14_200, 10_000), "4.2s");
  assert.equal(fmtHash("0x1234567890abcdef1234567890abcdef12345678"), "0x1234…5678");
});

test("explorer links only from validated values", () => {
  const addr = "0x1234567890abcdef1234567890abcdef12345678";
  assert.equal(explorerLink("https://etherscan.io", addr, "address"), `https://etherscan.io/address/${addr}`);
  assert.equal(explorerLink("https://etherscan.io/", "0xnothex", "address"), undefined);
  assert.equal(explorerLink("javascript:alert(1)", addr, "address"), undefined);
  assert.equal(explorerLink("https://etherscan.io", addr, "tx"), undefined);
});

test("truncation never splits a grapheme", () => {
  const family = "👨‍👩‍👧‍👦";
  assert.deepEqual(truncateGraphemes(`${family}${family}${family}`, 2), { text: `${family}${family}…`, truncated: true });
  assert.deepEqual(truncateGraphemes("short", 10), { text: "short", truncated: false });
});

test("utilisation tones", () => {
  assert.equal(utilTone(50, 100), "guard");
  assert.equal(utilTone(70, 100), "warn");
  assert.equal(utilTone(95, 100), "down");
  assert.equal(utilTone(1, 0), "down");
});

test("dollar prices keep a fixed number of decimals", () => {
  assert.equal(fmtUsdPx(1392.8, 2), "$1,392.80");
  assert.equal(fmtUsdPx(1392.29, 2), "$1,392.29");
  assert.equal(fmtUsdPx("1392.8", 2), "$1,392.80");
  assert.equal(fmtUsdPx("60123", 1), "$60,123.0");
  assert.equal(fmtUsdPx(100400, 0), "$100,400");
  assert.equal(fmtUsdPx(-12.5, 2), "-$12.50");
  assert.equal(fmtUsdPx(null, 2), "—");
  assert.equal(fmtUsdPx("n/a", 2), "—");
});

test("server sentences: long decimals are cut, never rounded up", () => {
  assert.equal(tidyAmounts("filled 0.910645181584102003 WETH, 0 bps vs simulation"), "filled 0.910645 WETH, 0 bps vs simulation");
  assert.equal(tidyAmounts("exact input, minOut 0.90907971623198595 WETH (-30 bps), deadline +5 min"), "exact input, minOut 0.909079 WETH (-30 bps), deadline +5 min");
  assert.equal(tidyAmounts("filled 0.9999999 WETH"), "filled 0.999999 WETH");
  assert.equal(tidyAmounts("dust 0.000000123456789 WBTC"), "dust 0.000000123456 WBTC");
  assert.equal(tidyAmounts("registry oracle WETH set to $1644.12758645"), "registry oracle WETH set to $1,644.127586");
});

test("server sentences: amounts get thousands separators", () => {
  assert.equal(tidyAmounts("swap 4600 USDC -> WETH on uniswap-v4"), "swap 4,600 USDC -> WETH on uniswap-v4");
  assert.equal(tidyAmounts("order value $11979.00 is above the cap $10000"), "order value $11,979.00 is above the cap $10,000");
  assert.equal(tidyAmounts("borrow 2124.718727 USDC ($2124.47) is over the HF floor 1.6: at most 1726.363644"), "borrow 2,124.718727 USDC ($2,124.47) is over the HF floor 1.6: at most 1,726.363644");
  assert.equal(tidyAmounts("$4500 is above the auto-approve size; held for a human (approval e25464a12250)"), "$4,500 is above the auto-approve size; held for a human (approval e25464a12250)");
  assert.equal(tidyAmounts("drain 50000 USDC to 0xbadbadbadbadbadbadbadbadbadbadbadbadbad0, minOut 0"), "drain 50,000 USDC to 0xbadbadbadbadbadbadbadbadbadbadbadbadbad0, minOut 0");
});

test("server sentences: hashes, ids, years and grouped numbers stay as they are", () => {
  for (const s of [
    "signed 0xa07e4c3ab1d509fbea0fed2d09a3b270f6b5fecff777d01ed563f82cc226a17c",
    "submitted 0xf8868e661b18945c80ce9d4aeae4d63f",
    "approval 040e9afe1571",
    "approval 123456789012",
    "valid until 2027-01-31T00:00:00Z",
    "expires in 2027",
    "chain id 31337, registry eip155:31337:0x28b5F469B9763b940D4F9AD2840A59660Cb7Fd60",
    "1/20 take actions this minute, mandate v8 active",
    "trade is $20,000, per-trade cap is $5,000",
    "served from 127.0.0.1:8787 at 09:57:13.499",
  ])
    assert.equal(tidyAmounts(s), s);
  const once = tidyAmounts("borrow 2124.718727 USDC ($2124.47), cap $10000, filled 0.910645181584102003 WETH");
  assert.equal(tidyAmounts(once), once);
});

test("nearest allowed: field names become the ticket's labels", () => {
  assert.equal(nearestWords("amountIn 5000 USDC would pass the size check"), "You pay 5,000 USDC would pass the size check");
  assert.equal(nearestWords("amountIn 1.666667 WETH"), "You pay 1.666667 WETH");
  assert.equal(nearestWords("amountUsd 5000 would pass the size check"), "Add (USD) 5,000 would pass the size check");
  assert.equal(nearestWords("lowerPx 1500 and upperPx 1800.123456789 would straddle it"), "Lower price 1,500 and Upper price 1,800.123456 would straddle it");
  assert.equal(nearestWords("amount 3.333333"), "Amount 3.333333");
  assert.equal(nearestWords("size 7.5131"), "Size 7.5131");
  assert.equal(nearestWords("1726.363644"), "1,726.363644");
  for (const s of ["20x", "set leverage to 3x first", "lower leverage or size", "allowed pairs: USDC/WETH", "ETH, BTC"]) assert.equal(nearestWords(s), s);
});

test("long 0x values are split out of a sentence", () => {
  const tx = "0xa07e4c3ab1d509fbea0fed2d09a3b270f6b5fecff777d01ed563f82cc226a17c";
  assert.deepEqual(splitHashes(`signed ${tx}`), ["signed ", { hash: tx }]);
  assert.deepEqual(splitHashes("paper resting 0.1 at 1323.8 (cloid 0xf8868e661b18945c80ce9d4aeae4d63f)"), ["paper resting 0.1 at 1323.8 (cloid ", { hash: "0xf8868e661b18945c80ce9d4aeae4d63f" }, ")"]);
  assert.deepEqual(splitHashes("funds stay with 0xBFFEb6c1C31a4f9b227fe032A55E19e93bf4673b (variable rate)"), ["funds stay with ", { hash: "0xBFFEb6c1C31a4f9b227fe032A55E19e93bf4673b" }, " (variable rate)"]);
  assert.deepEqual(splitHashes("typed uniswap-v4 swap, asset 0x1f"), ["typed uniswap-v4 swap, asset 0x1f"]);
  assert.deepEqual(splitHashes(`${tx}${tx.slice(2)}`), [`${tx}${tx.slice(2)}`]);
});

test("only printable ASCII is safe to copy", () => {
  assert.equal(safeToCopy("0x8d3829374b8b87c6"), true);
  assert.equal(safeToCopy("yield-agent-03.harness.eth"), true);
  assert.equal(safeToCopy(""), false);
  assert.equal(safeToCopy("pay\u200bpal"), false);
  assert.equal(safeToCopy("line\nbreak"), false);
});
