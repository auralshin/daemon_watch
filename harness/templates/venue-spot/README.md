# __VENUE_LABEL__

A spot venue plugin for [Mandate](https://www.npmjs.com/package/mandate-harness). Venue id: `__VENUE_ID__`.

The spot kit (`spotVenue`) does the mandate checks for each swap:
- the pair allow-list;
- the recipient pinned to the account;
- the per-trade cap at the oracle price;
- the quote's deviation from the oracle;
- `minAmountOut` set from the slippage cap and floored at the oracle bound;
- the balance;
- failing closed when a price or quote is missing.

You write the **connector**: the facts the kit needs and the transport.

## Files

| File | What |
|---|---|
| `index.ts` | the plugin; its in-memory pool passes every check, so start by replacing it |
| `index.test.ts` | the conformance battery (`venueConformance`) |
| `package.json` | npm metadata; `exports` points at `index.ts` |

## Run the tests

`mandate venue new` prints the exact command. It preloads Mandate's resolve hook, so that `mandate-harness/sdk` and `mandate-harness/sdk/testing` resolve to your install:

```bash
node --import <Mandate's resolve hook> --test index.test.ts
```

## Write the connector

| Method | Return |
|---|---|
| `tokens()` | `[{ symbol, decimals }]` the venue trades |
| `price(token)` | USD price from an independent oracle, never the pool's own price |
| `quote(swap)` | `{ amountOut }`, an executable exact-input quote in whole units |
| `balance?(token)` | spendable balance in whole units; the kit checks it when present |
| `build(swap, { minAmountOut })` | your payload; it must enforce `minAmountOut` on the venue itself |
| `simulate(payload)` | `{ pass, detail, amountOut? }`; the kit rejects an `amountOut` below `minAmountOut` |
| `submit(payload)` | `{ ref, txHash? }` |
| `reconcile(sub, payload)` | `{ pass, detail, fill? }` from the chain or the venue, never from the agent |
| `positions?()` | `[{ token, amount, usd }]` for the portfolio view |

When a read cannot get data, throw. Gate 4 then stops the action. Spot swaps have no risk-reducing path.

- **Settings:** add `settings: z.object({...})` to `defineVenue`. Mandate reads them from `config.json` under `venues.__VENUE_ID__`.
- **Secrets:** call `ctx.secrets.get("apiKey")`. Mandate looks first in `auth.json` under `venues.__VENUE_ID__.apiKey`, then in the env variable `MANDATE_<ID>_API_KEY` (your id in upper case, with `-` turned into `_`).
- **EVM venues:** call `requireEvm(ctx)` to get the host's clients and the agent account.

## The mandate block

```json
"__VENUE_ID__": { "pairs": [["USDC", "WETH"]], "max_trade_usd": 5000, "max_slippage_bps": 30, "max_price_deviation_vs_oracle_bps": 50 }
```

## Use it

1. Install the plugin. Either copy this folder into `~/.mandate/extensions/`, or run `mandate install <path>`.
2. Run `mandate venue enable __VENUE_ID__`.
3. Add the block above to your mandate.

For the full guide, see `docs/VENUES.md` in the harness.
