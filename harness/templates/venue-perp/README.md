# __VENUE_LABEL__

A perp venue plugin for [Mandate](https://www.npmjs.com/package/mandate-harness). Venue id: `__VENUE_ID__`.

The perp kit (`perpVenue`) does the mandate checks for you:
- the market allow-list and the leverage cap;
- the price band against the oracle, and taking slippage against the mid;
- the open-order cap and the order and position notional caps;
- the share of visible depth, the margin, and the isolated liquidation distance;
- failing closed when market data is missing.

Cancels and reduce-only orders stay open. You write the **connector**: the facts the kit needs and the transport.

## Files

| File | What |
|---|---|
| `index.ts` | the plugin; its in-memory exchange passes every check, so start by replacing it |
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
| `market(name)` | `{ name, maxLeverage, markPx, oraclePx, midPx?, book: { bids, asks }, delisted? }`; the book is best price first |
| `account()` | `{ equityUsd, availableUsd, positions, openOrders, leverage? }`; a market with no known leverage fails closed |
| `build(action)` | your payload (a signed order, cancel or leverage request) |
| `simulate(payload)` | `{ pass, detail }` |
| `submit(payload)` | `{ ref, txHash? }` |
| `reconcile(sub, payload)` | `{ pass, detail, fill? }` from the venue, never from the agent |

If a read cannot get its data, throw an error. Gate 4 then stops the action.

- **Settings:** add `settings: z.object({...})` to `defineVenue`. Mandate reads them from `config.json` under `venues.__VENUE_ID__`.
- **Secrets:** call `ctx.secrets.get("apiKey")`. Mandate looks first in `auth.json` under `venues.__VENUE_ID__.apiKey`. If it is not there, it reads the env variable `MANDATE_<ID>_API_KEY`: your id in upper case, with `-` turned into `_`.

## The mandate block

```json
"__VENUE_ID__": { "markets": ["ETH"], "max_leverage": 3, "max_notional_usd": 10000, "price_band_bps": 50, "max_slippage_bps": 30, "min_liquidation_distance_pct": 15, "max_open_orders": 10, "max_book_depth_share": 0.1 }
```

## Use it

1. Install the plugin: copy this folder into `~/.mandate/extensions/`, or run `mandate install <path>`.
2. Run `mandate venue enable __VENUE_ID__`.
3. Add the block above to your mandate.

For the full guide, see `docs/VENUES.md` in the harness.
