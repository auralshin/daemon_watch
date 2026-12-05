# Compound v3 venue (example)

A real lending venue for Mandate: the Compound v3 **Comet USDC market** on Ethereum mainnet (`0xc3d688B66703497DAA19211EEdff47f25384cdc3`, base token USDC). It is one file, `index.ts`, built on the SDK's lending kit. The kit runs every mandate check. The file only reads the market and moves calls.

| Action | Comet call | Notes |
|---|---|---|
| `supply` WETH (or any listed collateral) | `supply(asset, amount)` | Every supplied collateral asset backs the debt. |
| `supply` USDC | `supply(USDC, amount)` | Earns interest. It is not collateral. |
| `borrow` USDC | `withdraw(USDC, amount)` | Comet refuses borrows under `baseBorrowMin` (100 USDC). |
| `repay` USDC | `supply(USDC, amount)` | An amount at or above the debt (or `"max"`) becomes `uint256.max`, which repays exactly the debt. |
| `withdraw` | `withdraw(asset, amount)` | A USDC withdraw above the supplied balance is refused when the call is built, because Comet would turn the excess into a borrow. |
| `collateral` | none | Comet has no collateral switch, so the venue does not accept the action, and gate 1 stops it. |

Only the two-argument `supply` and `withdraw` are used. Funds always come from and go back to the account, so there is no destination field an agent could redirect.

## How it maps onto the kit

- **`assets()`** reads the base token and every collateral asset from `getAssetInfo`. It uses the **liquidation** collateral factor, so the health factor means what it means on Aave: the position is liquidated below 1. A collateral asset whose supply cap is zero counts as frozen. The asset list is cached for 60 seconds, on the host's clock.
- **`account()`** reads `balanceOf`, `borrowBalanceOf` and `collateralBalanceOf` for each asset, valued at Comet's own `getPrice`.
- **`simulate()`** runs the exact calls, plus the post-trade balance reads, through `eth_simulateV1` from the session key. It reports `healthFactorAfter` and `debtUsdAfter`, and the kit checks both against the mandate. A revert is decoded to Comet's error name, such as `NotCollateralized`, `BorrowTooSmall` or `Paused`.
- **`reconcile()`** waits for the receipt and finds Comet's own `Supply`, `Withdraw`, `SupplyCollateral` or `WithdrawCollateral` event for the account. The moved amount must match what was built.
- **AgentAccount:** with `executeVia: "agent-account"` (the host default), every call is wrapped in `AgentAccount.execute(target, 0, data)`. The account's owner must first allow these on the account:
  - Comet's `supply` (`0xf2b9fdb8`) and `withdraw` (`0xf3fef3a3`);
  - `approve` on each token, with Comet as the spender.

  With `executeVia: "direct"`, the session key must be the account itself.

The kit's health-factor floor uses the liquidation factor. Comet's own borrow limit uses the lower borrow factor. With a `min_health_factor` close to 1, a borrow can pass gate 4 and still be stopped at gate 6 with `NotCollateralized`.

## Mandate block

```json
"compound-v3": { "supply": ["WETH", "USDC"], "borrow": ["USDC"], "min_health_factor": 1.5, "max_borrow_usd": 5000, "max_trade_usd": 10000 }
```

## Tests

`index.test.ts` starts an anvil fork of mainnet on port 8670 at block 26516394, unless one is already running there. It then runs:
- the conformance battery against the real market;
- through the gate pipeline: supply 5 WETH, borrow 2000 USDC, and a borrow past the HF floor, which is rejected at gate 4. The `nearest` amount it suggests passes Comet's simulation;
- a collateral switch, which is stopped at gate 1;
- a USDC withdraw that would borrow, which is refused at build;
- an exact repay, a repay of `"max"`, and a repay above the debt, which is clamped to the debt;
- a USDC supply, then withdraws of `"max"`;
- the AgentAccount calldata shape.

```bash
# from harness/; skipped without MAINNET_RPC_URL (an archive RPC, e.g. https://eth.drpc.org)
MAINNET_RPC_URL=https://eth.drpc.org node --import ./src/cli/resolve.ts --test examples/venue-compound-v3/index.test.ts
```

The test imports the gate pipeline straight from the harness source (`../../src/core/pipeline.ts`), because the SDK does not export it. That is why the test is not part of the published package.

## Use it

On a fork or a live EVM environment (`mandate fork up`), run:

```bash
mandate install ./examples/venue-compound-v3
mandate venue enable compound-v3
```

Then add the block above to your mandate. In paper mode, with no EVM chain configured, the venue refuses to start.
