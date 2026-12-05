import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { roundPrice, roundSize } from "../../core/perp-math.ts";

describe("tick and lot rounding", () => {
  it("keeps 5 significant figures and at most 6 - szDecimals decimals", () => {
    assert.equal(roundPrice(59265.5, 5), "59266"); // BTC: integers only at this level
    assert.equal(roundPrice(1670.14, 4), "1670.1"); // ETH: one decimal
    assert.equal(roundPrice(0.123456, 0), "0.12346");
    assert.equal(roundPrice(0.0012345678, 2), "0.0012"); // decimal cap beats sig figs
    assert.equal(roundPrice(123456.7, 0), "123457"); // above 5 sig figs, integers are always allowed
  });
  it("rounds toward safety without float floor/ceil errors", () => {
    assert.equal(roundPrice(0.29, 0, "down"), "0.29");
    assert.equal(roundPrice(1670.1, 4, "up"), "1670.1");
    assert.equal(roundPrice(1670.11, 4, "up"), "1670.2");
    assert.equal(roundPrice(1670.19, 4, "down"), "1670.1");
  });
  it("emits wire strings with no trailing zeros", () => {
    assert.equal(roundPrice(3000.04, 4), "3000");
    assert.equal(roundPrice(9999.96, 4, "up"), "10000");
    assert.equal(roundSize(0.01, 4), "0.01");
    assert.equal(roundSize(5, 2), "5");
  });
  it("floors sizes to szDecimals and survives float noise", () => {
    assert.equal(roundSize(0.12349, 4), "0.1234");
    assert.equal(roundSize(0.29, 2), "0.29");
    assert.equal(roundSize(1.005, 2), "1");
    assert.equal(roundSize(0.00009, 4), "0");
  });
  it("rejects non-positive prices", () => {
    assert.throws(() => roundPrice(0, 4));
    assert.throws(() => roundPrice(Number.NaN, 4));
  });
});
