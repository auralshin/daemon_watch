# __VENUE_LABEL__

A lending venue plugin for [Mandate](https://www.npmjs.com/package/mandate-harness). Venue id: `__VENUE_ID__`.

The lending kit (`lendingVenue`) does the mandate checks: asset allow-lists, `onBehalfOf` pinned to the account, the health-factor floor projected after the trade, the per-trade and total-borrow caps, failing closed when data is missing, and keeping repay open. You write the **connector**: the facts the kit needs and the transport.

## Files

| File | What |
|---|---|
| `index.ts` | the plugin; its in-memory market passes every check, so start by replacing it |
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
| `assets()` | every listed asset: `symbol`, `decimals`, `collateralFactorBps` (liquidation threshold, 0 if it cannot back debt), `borrowable`, optional `paused`/`frozen` |
| `account()` | `collateral: [{ asset, usd, enabled? }]` and `debt: [{ asset, usd }]` in USD from the protocol; optional `healthFactor` |
| `price(asset)` | USD price from the protocol's own oracle |
| `build(action)` | your payload (calldata, a signed request). Destinations are always the account |
| `simulate(payload)` | `{ pass, detail, healthFactorAfter?, debtUsdAfter? }`. The kit checks both against the mandate |
| `submit(payload)` | `{ ref, txHash? }` |
| `reconcile(sub, payload)` | `{ pass, detail, fill? }` from the chain or the venue, never from the agent |

Throw from a read when data is missing. Gate 4 then stops the action. Only `repay`, and `withdraw` with no debt, keep a path open.

- **Settings:** add `settings: z.object({...})` to `defineVenue`. They come from `config.json`, under `venues.__VENUE_ID__`.
- **Secrets:** read them with `ctx.secrets.get("apiKey")`. The value comes from `auth.json`, under `venues.__VENUE_ID__.apiKey`. If it is not there, it comes from the env variable `MANDATE_<ID>_API_KEY`: your id in upper case, with `-` turned into `_`.
- **EVM:** a venue on an EVM chain uses `requireEvm(ctx)`, which returns the host's clients and the agent account.

## The mandate block

```json
"__VENUE_ID__": { "supply": ["WETH", "USDC"], "borrow": ["USDC"], "min_health_factor": 1.5, "max_borrow_usd": 20000, "max_trade_usd": 10000 }
```

## Use it

Copy this folder into `~/.mandate/extensions/`, or run `mandate install <path>`. Then run `mandate venue enable __VENUE_ID__` and add the block above to your mandate. See `docs/VENUES.md` in the harness for the full guide.
