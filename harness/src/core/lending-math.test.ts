import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { healthFactor, maxAdditionalBorrowUsd, maxWithdrawUsd } from "./lending-math.ts";

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)) + 1e-12;

describe("lending-math", () => {
  const legs = [{ usd: 8220, factorBps: 8400 }];

  it("withdrawing the max leaves HF exactly at the floor", () => {
    const w = maxWithdrawUsd(legs, 2000, 1.6, 8400);
    assert.ok(close(healthFactor([...legs, { usd: -w, factorBps: 8400 }], 2000), 1.6));
  });

  it("borrowing the max leaves HF exactly at the floor", () => {
    const b = maxAdditionalBorrowUsd(legs, 2000, 1.6);
    assert.ok(close(healthFactor(legs, 2000 + b), 1.6));
  });

  it("withdraw is unbounded with no debt or a non-collateral asset, and zero below the floor", () => {
    assert.equal(maxWithdrawUsd(legs, 0, 1.6, 8400), Number.POSITIVE_INFINITY);
    assert.equal(maxWithdrawUsd(legs, 2000, 1.6, 0), Number.POSITIVE_INFINITY);
    assert.equal(maxWithdrawUsd(legs, 5000, 1.6, 8400), 0);
  });
});
