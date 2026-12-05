# Mandate

A trading agent in your terminal, with your own keys. What [pi](https://pi.dev) is for coding, Mandate is for trading.

You write a **mandate**: which venues, which assets, how big, how much leverage, which health-factor floor. The agent can only send typed actions. Each action passes eight gates in code before anything is signed. Anyone can add a new trading or lending venue as a plugin.

> **Status (2026-11-29).**
> - **Run from a checkout, with a local mock model:** `init`, `login`, `doctor`, the interactive session (a held action approved inline), `-p`, `--mode json`, `rpc`, `mcp`, `serve`, `backtest`, `venue new`, `install <path>` and paper trading on Hyperliquid.
> - **Not run yet:** a real model provider, `fork up`, `keys set`, and installing from npm or git.
> - **Not on npm yet:** `npm install -g mandate-harness` will work once the package is published.
> - **Not re-run end to end since venues became plugins:** the fork venues (Aave, Uniswap) and Hyperliquid live.
> - **Built this wave:** saved state, signed mandates, watch mode, notifications and the replay benchmark, now wired into `mandate`, plus new on-chain guards. See [This wave](#this-wave-built-and-planned).

## Install

From a checkout (you need Node 24):

```bash
cd harness && npm ci
alias mandate="node $PWD/src/cli/main.ts"
```

Once the package is published:

```bash
npm install -g mandate-harness    # installs the `mandate` command
```

## Quick start

```bash
mandate init                # creates ~/.mandate: paper mode and a conservative mandate
mandate login anthropic     # or openai, or oss for any OpenAI-compatible server
mandate doctor              # checks config, keys, mandate, venues and the model API
mandate                     # the interactive session
```

Type a task, such as "buy a little ETH". The session shows each step as it happens:
- every tool call, with a strip of eight dots, one per gate;
- the fill;
- for an action above your auto-approve size, a pause that asks `approve? [y/N]`.

Escape stops a running turn. The footer shows the model, the environment, the mandate's status and hash, NAV and venues. `/help` lists the slash commands.

For one task without the session, use `mandate -p "show my portfolio"`.

Paper mode needs no venue keys and no Foundry. It trades Hyperliquid on live mainnet prices with simulated fills. The paper account is saved, so it survives a restart. Run one `mandate` process at a time on a home ([why](docs/CLI.md#saved-state)).

Every command and slash command: [docs/CLI.md](docs/CLI.md).

## Your keys

Keys stay on your machine. The agent never holds them: it can only ask the harness to act. Keys are never put in a prompt, and errors are redacted before the model sees them (with one gap, see [Security model](#security-model)).

| Key | How to set it | Where it lives |
|---|---|---|
| Model key | `mandate login anthropic\|openai\|oss` (masked prompt) | `auth.json` → `providers` |
| Venue secret | `mandate keys set <venue> <name>`, e.g. `mandate keys set hyperliquid agentKey` | `auth.json` → `venues.<venue>.<name>` |
| EVM key | `mandate keys set evm sessionKey\|ownerKey\|mainnetRpcUrl` | `auth.json` → `evm` |

`mandate keys list` shows what is set and where it came from. Values are masked to their first 3 and last 2 characters.

**Precedence for model keys:** a flag (`--api-key`, `--base-url`) beats `auth.json`, and `auth.json` beats the environment variable. The variables are `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` (and `OPENAI_BASE_URL`), and `OSS_BASE_URL` with `OSS_API_KEY`. The `oss` provider covers Ollama, vLLM, OpenRouter, Groq, Together and others.

**Venue plugins get only their own secrets.** A plugin calls `ctx.secrets.get(name)`. That reads two places, in order:
1. `auth.json` → `venues.<id>.<name>`;
2. the environment variable `MANDATE_<ID>_<NAME>`. For example, venue `my-lend` asking for `apiKey` reads `MANDATE_MY_LEND_API_KEY`.

The venue id is always part of the name, so `secrets.get` cannot reach a model key or another venue's key. The built-in Hyperliquid venue also accepts `HL_AGENT_KEY`. Only the host can grant such an alias.

One exception: when one installed venue id is another id plus `-something` (`foo` and `foo-bar`), **both** venues lose the environment fallback. Their names could collide (`foo` + `barKey` and `foo-bar` + `key` both map to `MANDATE_FOO_BAR_KEY`). Save their secrets in `auth.json` with `mandate keys set`. No warning is printed.

**The home directory** is `~/.mandate/`. Set `MANDATE_HOME` to move it.

| Path | What |
|---|---|
| `config.json` | Settings, readable. See the table below. |
| `auth.json` | Every secret. Always written with mode 0600. Never logged or put in a prompt. |
| `mandate.json` | Your signed mandate. `mandate init` writes a conservative one and never overwrites an existing one. |
| `extensions/` | Your own extension files and folders, loaded at start. |
| `packages/` | Packages installed with `mandate install` (an npm prefix). |
| `sessions/` | Conversations, one JSONL file each (mode 0600): your messages and the agent's final answers, never tool output. |
| `memory.json`, `data/` | Agent memory; nonces, caches, the fork's deployment file and logs. |

`config.json` fields:

| Field | Default | What |
|---|---|---|
| `provider`, `model` | `anthropic`, `claude-sonnet-5-5` | The default model. |
| `env` | `paper` | `paper`, `fork` or `live`. |
| `enabled` | `["hyperliquid"]` | Venue ids to start. `mandate venue enable <id>` adds one. |
| `venues` | `{}` | Non-secret settings per venue id, checked by each plugin's own schema. |
| `allowMainnet` | `false` | Must be `true` to trade on an Ethereum mainnet deployment. |
| `dryRun` | `false` | `true` runs every gate and submits nothing. |
| `evm` | none | `{ rpcUrl, deployment, executeVia }` for the EVM venues. `mandate fork up` writes it. |

## Environments

| Environment | What happens |
|---|---|
| **paper** (default) | Hyperliquid on live mainnet prices, with simulated fills. No keys needed. The EVM venues need `fork` or `live`. |
| **fork** | A local anvil fork of Ethereum mainnet, running the real Aave v3, Aave v4 and Uniswap v4 plus our guard contracts. `mandate fork up` sets it up; it needs Foundry, an archive RPC and a repo checkout. Hyperliquid stays in paper mode. |
| **live** | Your keys. Hyperliquid trades on **testnet** through an API wallet you approved, which cannot withdraw. It needs `mandate keys set hyperliquid agentKey` and `"venues": { "hyperliquid": { "master": "0x..." } }` in `config.json`. EVM venues use the `evm` block and your session key. |

Safety switches:
- **`allowMainnet`.** In `fork` and `live`, a deployment on any chain that is not a local fork or a known testnet is refused unless `"allowMainnet": true` is set. So is any enabled venue whose settings say `"network": "mainnet"`. `"mode": "paper"` exempts only Hyperliquid, the one venue with a paper mode; on a plugin venue it changes nothing. With `allowMainnet` on in `live`, a warning prints at start.
- **Hyperliquid mainnet.** The adapter refuses live mainnet outright: "live Hyperliquid trading is testnet-only in this version".
- **Missing keys.** A venue that cannot start, for example live Hyperliquid without its key, stops the whole start. Nothing half-runs.

## The mandate and the eight gates

The mandate is one JSON file. A human approves it, and its keccak hash is shown everywhere. It has portfolio limits and one block of limits per venue:

```json
{
  "expires": "2027-02-27T00:00:00Z",
  "portfolio": { "max_drawdown_24h_pct": 2, "max_gross_exposure_usd": 5000, "max_daily_turnover_usd": 10000,
                 "auto_approve_below_usd": 250, "max_actions_per_minute": 6 },
  "venues": {
    "hyperliquid": { "markets": ["ETH", "BTC"], "max_leverage": 2, "max_notional_usd": 1000, "price_band_bps": 50, "max_slippage_bps": 30,
                     "min_liquidation_distance_pct": 25, "max_open_orders": 5, "max_book_depth_share": 0.05 },
    "aave-v3": { "supply": ["WETH", "USDC"], "borrow": ["USDC"], "min_health_factor": 2, "max_borrow_usd": 1000, "max_trade_usd": 1000 }
  }
}
```

This is a shortened version of what `mandate init` writes. The full file also has an id, a version, the approvers, and blocks for `uniswap-v4` and `aave-v4`. It expires 90 days after `init`.

The mandate loads once at start, and a bad one stops the start. These all stop it:
- a malformed file;
- a typo in a limit name (the standard blocks are strict);
- a block for a venue that is not installed.

An installed venue with no block simply cannot act.

Every action takes the same path, whoever sends it: the agent, an MCP or RPC client, the web UI ticket, a strategy, or the simulator (with the mandate on).

| # | Gate | What it checks |
|---|---|---|
| 1 | schema | Hidden characters anywhere. The venue must be installed. The action must be one its kind takes. Strict field rules: tickers, decimal strings, addresses, no unknown fields. |
| 2 | rate limit | Actions per minute, per caller. Separate budgets for taking, quoting and risk-reducing actions. |
| 3 | policy | The mandate has not expired. The venue has a block. The asset, pair or market is allow-listed. Destinations are pinned to your account. The kill switch is off. |
| 4 | risk | Venue limits: trade size, borrow cap, health factor after the trade, leverage, price band vs the oracle, slippage, book-depth share, liquidation distance, open orders. Then portfolio limits: gross exposure, 24h turnover and the 24h drawdown breaker. Only *added* exposure counts against the cap, so a sale into a stablecoin can pass even when you are over it (when the venue reports that, see [This wave](#this-wave-built-and-planned)). Missing data, or a NaN in any venue's numbers, means no. Above the auto-approve size, the action is held for a human. |
| 5 | build | The harness builds the transaction or order. The model never does. |
| 6 | simulate | The outcome is simulated first: `eth_call` on EVM, the order book on Hyperliquid. |
| 7 | submit | Sent and signed by the harness: the agent's session key on EVM, your API wallet on Hyperliquid live. Paper venues simulate the fill. |
| 8 | reconcile | The result is read back from the chain or venue, never taken from the agent. A mismatch is reported as `reverted`. |

A preview stops after gate 6. So does an execute when `dryRun` is on. The agent must preview an action, and the preview must pass, before it can execute that exact action.

**What this guarantees**, enforced by code and not by the prompt.

For every venue, the core enforces:
- The model only sends typed actions. It never holds a key and never builds a transaction.
- No venue acts without a block in the mandate.
- Portfolio limits hold: actions per minute, gross exposure, 24h turnover and the drawdown breaker.
- Large actions wait for you. An approval is bound to that exact action and that mandate hash. It works once and expires after 10 minutes, and the approved action runs through every gate again.
- An expired mandate, a tripped drawdown breaker or the kill switch leaves only risk-reducing actions open.

In the built-in venues, and in plugins built on the kits, the venue code also enforces:
- Only allow-listed assets, pairs and markets trade, and no venue limit can be exceeded.
- Funds and debt cannot be sent elsewhere: every `recipient` and `onBehalfOf` must be your own account.
- Missing data blocks an action instead of letting it through (fail closed).

A plugin that skips the kits must do these checks itself.

**What it does not guarantee:**
- Good trades. The agent can still lose money inside your limits.
- Full checks on risk-reducing actions. This is by design, so you can always get out:
  - which actions count, in the built-in venues and kits: repay, withdraw when a fresh account read shows no debt (a failed read counts as debt), cancel and reduce-only orders;
  - what they skip: expiry, the breaker, exposure, turnover, approvals and the kill switch;
  - they also pass when risk data is missing;
  - after gate 4 re-reads the venue, the core asks again; if the action no longer reduces risk, it is rejected and must be sent again for the full checks.
- Honest plugins. A venue plugin's checks run in your process. If it lies, the core cannot always tell (see [Security model](#security-model)).
- Several processes at once. Turnover, NAV, approvals and the paper account are saved to disk, but only turnover is shared by processes running together on one home. Run one trading process per home. [Details](docs/CLI.md#saved-state).

## Adding a venue

Every venue is a plugin of one of three kinds. The kind fixes the actions, so the agent, its tools, the UI and the simulator handle a new venue without changes.

| Kind | Actions | Standard mandate block |
|---|---|---|
| `spot` | `swap` (`lp-add`/`lp-remove` are simulation-only) | `pairs`, `max_trade_usd`, `max_slippage_bps`, `max_price_deviation_vs_oracle_bps` |
| `lending` | `supply`, `withdraw`, `borrow`, `repay`, `collateral` | `supply`, `borrow`, `min_health_factor`, `max_borrow_usd`, `max_trade_usd` |
| `perp` | `order`, `cancel`, `leverage` | `markets`, `max_leverage`, `max_notional_usd`, `price_band_bps`, `max_slippage_bps`, `min_liquidation_distance_pct`, `max_open_orders`, `max_book_depth_share` |

```bash
mandate venue new acme-lend --kind lending   # scaffold with a fake connector and a passing conformance test
# edit ./acme-lend/index.ts, run the test command it printed
mandate install ./acme-lend
mandate venue enable acme-lend
# add an "acme-lend" block to ~/.mandate/mandate.json
```

You write a **connector**: what the venue knows (assets, account, prices) and how to send to it (build, simulate, submit, reconcile). A **kit** turns it into a full venue with the standard checks:

```ts
import { defineVenue, lendingVenue } from "mandate-harness/sdk";

export default defineVenue({
  id: "my-lend",
  kind: "lending",
  label: "My lending market",
  create: (ctx) =>
    lendingVenue(ctx, {
      assets: async () => [{ symbol: "USDC", decimals: 6, collateralFactorBps: 8000, borrowable: true }],
      account: async () => ({ collateral: [], debt: [] }),
      price: async (asset) => 1,
      build: async (action) => ({ action }),
      simulate: async () => ({ pass: true, detail: "simulated" }),
      submit: async () => ({ ref: "tx-1" }),
      reconcile: async () => ({ pass: true, detail: "confirmed" }),
    }),
});
```

Points to know:
- The kits are `spotVenue(ctx, connector)`, `lendingVenue(ctx, connector)` and `perpVenue(ctx, connector)`.
- `create` is synchronous. Do any network setup lazily, inside the connector.
- `venueConformance(plugin, fixtures)` from `mandate-harness/sdk/testing` runs a standard `node:test` battery against your plugin.

Guides:
- Step by step, with a real Compound v3 example: [docs/VENUES.md](docs/VENUES.md).
- Plugin format, loading and trust: [docs/EXTENSIONS.md](docs/EXTENSIONS.md).

## Extensions and packages

An extension is a file, folder or package whose default export is one of:
- a venue plugin;
- a strategy;
- a bundle, `defineExtension({ venues, strategies, prompts })`.

At start, `mandate` loads three groups in this order:
1. the built-in venues;
2. the files and folders in `~/.mandate/extensions/`;
3. the packages in `~/.mandate/packages/`.

A duplicate venue id, or a file that does not load, stops the start. So no extension can take over a built-in id.

```bash
mandate install npm:<pkg>        # or git:<url>, or a local path (linked in place)
mandate list                     # what is installed, without loading it
mandate uninstall <name>
```

Extension files can import `mandate-harness/sdk`, `zod` and `viem` by bare name. The CLI maps those names to the running copy of Mandate.

Extensions run inside the Mandate process, with your permissions. Install only code you trust. `mandate install` says so every time, and so does every agent session (interactive, `-p`, `rpc`, `mcp`) that loads an extension. Details: [docs/EXTENSIONS.md](docs/EXTENSIONS.md).

## Modes

| Mode | Command | Use |
|---|---|---|
| Interactive | `mandate` | Chat with the agent, see every gate, approve held actions inline. |
| Print | `mandate -p "rebalance 10% into ETH"` | One task. The final answer goes to stdout. The exit code is the outcome: 0 done, 1 failed, 2 usage error, 3 an action is still held for approval. |
| JSON events | `mandate -p "..." --mode json` | The same, as one JSON event per line, for scripts. |
| RPC | `mandate rpc` | JSON lines over stdin and stdout, for programs not written in Node. Held actions wait for an `approve` call. |
| SDK | `import { createTradingSession } from "mandate-harness"` | Embed the agent in a Node program. It reads the same home directory, with three differences: it always submits (it ignores `dryRun`), the EVM venues need chain clients passed as the `evm` option, and Hyperliquid stays in paper mode in `live` until `venues.hyperliquid.mode` is `"live"`. |
| Server | `mandate serve [--port 8787]` | The web UI, the REST API and MCP over HTTP (`/mcp`). |
| MCP over stdio | `mandate mcp` | Plug Mandate into Claude Code or any MCP client. Tools: `get_mandate`, `get_portfolio`, `preview`, `execute`. |
| Backtest | `mandate backtest --strategy mean-reversion --market ETH --days 90 --scenario flash-crash` | The simulator from the terminal. |

In print, JSON and MCP modes nobody sits at a keyboard. So a held action stays held, and nothing is sent.

`mandate serve` runs the existing server. Know these limits:
- It runs only the four built-in venues, not your extensions.
- It refuses to start while your mandate has a block for a plugin venue ("which is not installed").
- It needs a reachable chain (the fork). While it cannot read the on-chain kill switch, every venue stays paused.
- It listens on every network interface and says so at start. Anyone who can reach the port can start agent runs on your model key (rate-limited, but with no token), so keep the port firewalled.

## The simulator

Backtests run the **same gates as live**. `mandate backtest` uses your home mandate, and it also runs strategies from your extensions. It prints two sets of metrics, with the mandate and without it (the "ghost" run), and how many actions each gate stopped.

- **Data:** Hyperliquid history (1h, 4h or 1d candles), or synthetic paths with `--synthetic`.
- **Strategies:** `mean-reversion`, `momentum`, `funding-carry`, `avellaneda-stoikov` (market making), `lp-range` (Uniswap LP), `lending-loop` (Aave).
- **Stress scenarios:** `flash-crash`, `depeg`, `funding-spike`, `liquidity-vanish`, `oracle-stale`, `gap-through-stops`, `oct-10-cascade`, `capo-oracle-offset`.
- **In the web UI:** the Strategy Lab adds paper trading on live data, Merton jump paths, and a Black-Scholes pricer with greeks. The server's simulator uses `harness/mandate.json` and the built-in strategies only.

## Security model

**What code enforces.** These hold however the model is tricked:
- the eight gates and the mandate;
- pinned destinations;
- approvals bound to the exact action;
- the kill switch on every venue;
- strict typed actions;
- hidden-character rejection;
- secret redaction in errors and tool results.

On the fork, the built-in venues also have on-chain guards. These are deployed from the repo's demo mandate (`harness/mandate.json`), not from your home mandate: their limits and the stored hash match that file.
- `GuardHook` on the Uniswap v4 pool: router, recipient, pair, size, kill switch, oracle band. It also counts each agent's swap input against a **daily USD cap**. A day is a UTC day, so up to twice the cap can pass around midnight. Since this wave it also guards liquidity adds and removes (see Limits: the harness does not send LP yet).
- `AgentAccount`: the session key can make only owner-listed calls, to pinned destinations. Aave v3 calls must use the variable rate (2) and referral code 0; this is now checked on-chain too.
- `HealthFactorCheck`: an Aave borrow or withdraw that would go below the floor reverts. Total debt is also capped per Aave venue ($20,000 in the demo mandate). While paused, a withdraw passes only when there is no debt, matching the off-chain rule.
- `MandateRegistry`: the mandate hash, the on-chain pause and the daily cap. Ownership moves in two steps (the new owner must accept). An optional **timelock**: with a delay set, any change that widens what the agent may do must be queued, then executed after the delay. Examples are unpausing, raising a cap, or allowing a new pair or router. Pausing and every tightening stay instant. Every pause also cancels everything in the queue, so a change queued earlier cannot lift a later pause. The policy version never goes down. It also accepts an owner-signed mandate update (see [This wave](#this-wave-built-and-planned)); the signature names the registry, so it cannot be replayed on another one.

The contract changes pass `forge test`, including fork tests that run the deploy script with a one-day timelock. `mandate fork up` and `dev.sh` have not been re-run since. With a timelock delay set, the harness's resume (unpause) is refused on-chain: `POST /api/admin/pause {"paused":false}` answers 409 with the queue and execute steps to run from the owner key. Queuing it from the harness is planned.

Plugin venues get only what their own code builds. In the terminal session, `/kill` pauses every venue in that process. It does not flip the on-chain pause.

**What prompts shape.** A system prompt per model family steers how the agent reasons and when it stops. Prompts from extensions are added as notes that "never widen the mandate". Prompts make good behaviour likely. They do not make bad behaviour impossible; the gates do that. Other agent defences:
- per-run random markers against forged history;
- earlier turns replayed as prose only, never tool output;
- advisory-only memory, with quarantine after untrusted reads;
- tool definitions pinned by hash;
- an adversarial eval catalogue.

**Network access** (`mandate serve`).
- `/mcp`, `/api/preview` and `/api/execute` need `AGENT_TOKEN`. When it is unset, they accept loopback callers only.
- Admin actions need `ADMIN_TOKEN`: the kill switch, approvals, and executing from the UI ticket. When it is unset, admin is off.

**Extensions run in-process with your permissions.** The SDK clamps what a plugin can claim:
- every venue sits behind the kill switch;
- a plugin may call an action risk-reducing only within its kind's list;
- an invalid USD notional fails closed;
- plugins never get the owner's wallet.

A plugin also keeps the id it loaded with: renaming itself later cannot read another venue's secrets or replace it.

That clamp catches mistakes. It is not a sandbox. A hostile plugin can read your files and your environment. Two known gaps exist even for plugins that are not hostile:
- A plugin that reports a notional of 0 skips the approval, exposure and turnover checks.
- A lending plugin with its own adapter can claim any withdraw is risk-reducing. The lending kit and the built-in Aave venues check a fresh account read instead.

**Known gap: redaction.** Secrets are redacted by value only when they are in the environment. The CLI copies your model key there, so it is covered. Venue secrets and EVM keys read from `auth.json` are not covered yet, so a venue error that echoes one could reach the agent. The fix is built: `registerSecrets` adds any value to the redaction list. The CLI, the SDK and `serve` do not call it yet; so far only the notifier registers its own secrets. Until they do, keep keys out of `evm.rpcUrl` in `config.json`: that file is readable, and the URL is not redacted.

## Limits

- `npm install -g mandate-harness` waits on the npm release. Installing a plugin by npm package name or git URL has not been tested yet; local paths have.
- Hyperliquid live trading is testnet only.
- `mandate serve` does not load extensions, and will not start with a plugin venue's block in the mandate.
- `mandate fork up` deploys the on-chain guards with the repo's demo mandate, not yours.
- Uniswap v4 LP is simulation-only in the harness. The on-chain side is built: the hook guards liquidity adds and removes, and a `GuardedLiquidityRouter` sends them. But the harness venue still refuses LP actions. Removing liquidity stays open on-chain while paused, so exits are never trapped. There is no on-chain oracle check on LP adds; only the off-chain maximum amounts protect them.
- `AgentAccount` stands in for a standard smart account. The same session rules are built as an ERC-7579 executor module (`AgentPolicyModule`), tested on a mock account; the harness does not use it yet. The owner key sits on the server so the kill switch can be a button. On mainnet it would be a multisig behind the registry's timelock.
- In agent-account mode, the on-chain account rules list only WETH, USDC and WBTC. An asset found by discovery passes the harness's gates, then fails at simulate until the deploy lists it. Direct mode has no such list.
- Rate limits, the feed and simulator runs live in memory. Turnover, NAV, approvals and the paper account are saved, one folder per environment and account. Run one trading process per home: only turnover is shared between processes. [Details](docs/CLI.md#saved-state).
- Backtests that score an LLM agent should use data from after the model's training cutoff.

## This wave: built and planned

What the roadmap of 2026-11-29 added, checked against the code. Each row has one of three states:
- **Works:** `mandate` uses it today.
- **Built:** the code and its tests exist, but the `mandate` command, the SDK session and `mandate serve` do not call it yet.
- **Planned:** not built yet.

| Feature | State | What it does |
|---|---|---|
| Fresh debt check for withdraw | Works | The built-in Aave venues and the lending kit read the account again before they call a withdraw risk-reducing. The core asks once more after gate 4's read. This closes the reproduced case where a withdraw right after a borrow skipped the kill switch and approvals. |
| Bad numbers fail closed | Works | A NaN or infinite value in a venue snapshot makes that venue count as failed, so risk-increasing actions stop at gate 4. An infinite health factor or liquidation distance is still allowed: it means no debt. |
| Duplicate keys in `mandate.json` | Works | A key written twice in one object stops the load. Before, a reader saw the first and the parser kept the last. |
| Exits not trapped at the exposure cap | Works for spot-kit plugins; planned for the built-in Uniswap venue | A venue may report how much an action changes gross exposure (`exposureDeltaUsd`). Selling into a stablecoin lowers it, so gate 4 lets it through. Turnover, approvals and the breaker still count the full size. |
| Token, pool and reserve discovery | Works (Aave tested on a fork; the Uniswap swap path not run on a fork) | No more built-in WETH/USDC/WBTC maps. Aave: any reserve the protocol lists, named by its exact on-chain symbol in the mandate. Uniswap: the pools in the deployment file that use the guard hook (`ethPool`, `btcPool`, and an optional `pools` list, which `mandate serve` still drops), with symbols and decimals read from each token. A name that matches nothing, or more than one, is refused. Token symbols come from the chain, so they never appear in errors, and in labels only when they look like a plain ticker. |
| Saved safety state | Works | 24h turnover, 24h NAV samples (the drawdown peak), approvals and the Hyperliquid paper account are saved to disk, one folder per environment and account, so a restart keeps them. Run one trading process per home. [Details](docs/CLI.md#saved-state). |
| Redaction of `auth.json` keys | Built | `registerSecrets` adds values to the redaction list. Not called by the CLI, SDK or `serve` yet. |
| Signed mandates | Works (`mandate sign`) | The owner signs the mandate file's hash with an EIP-712 signature bound to the chain, account and registry, saved next to it as `mandate.sig.json`. Required by default in `live`: loading refuses a missing, invalid or older version. The registry can also accept the same signature on-chain. [Details](docs/CLI.md#signed-mandates). |
| On-chain daily cap, debt cap, Aave pins, two-step ownership, timelock | Built in contracts | See [Security model](#security-model). |
| ERC-7579 module | Built in contracts | `AgentPolicyModule`: the session rules for standard smart accounts. Not used by the harness yet. |
| Live Uniswap v4 LP | On-chain built; harness planned | See [Limits](#limits). |
| Watch mode | Works (`mandate watch`, `/watch`) | Cheap checks in code (health factor, funding, drift, liquidation distance, drawdown, price). The model runs only when one fires, within a daily budget. [Details](docs/CLI.md#watch-mode). |
| Notifications and approval links | Works (`mandate notify`) | Webhook, Telegram and Slack messages. `serve` and `watch` add signed one-click Approve and Reject links. These are bearer links: anyone who sees the message can approve, so send them only to a private chat or channel. [Details](docs/CLI.md#notifications-and-approval-links). |
| Replay benchmark | Works (`mandate eval`) | Runs models through the same market window with injected research and scores PnL, drawdown and injection resistance. [Details](docs/CLI.md#replay-benchmark). |
| One shared extension loader | Built; hosts planned | `loadHomeExtensions` loads built-ins, `extensions/` and `packages/` the same way for every host. The CLI and the SDK still use their own loaders, and `serve` loads none. |
| `serve` safe defaults | Planned | Bind 127.0.0.1 unless told otherwise (`--host`), require `AGENT_TOKEN` for agent runs when live, enforce `allowMainnet`, pass the chain, execution mode and Hyperliquid network through. |
| Web sessions and trade analytics | Planned | Saved CLI sessions in the Agent tab; rejections per gate and simulated vs filled price in Portfolio and Audit. |

## The web app and the fork, from a checkout

`./dev.sh` (repo root) runs the whole demo stack:
- it starts an anvil fork of Ethereum mainnet at block 26516394 (chain id 31337, so nothing it signs can replay on mainnet);
- it deploys the guard contracts next to the real Aave v3, Aave v4 and Uniswap v4;
- it funds the agent account;
- it serves the web UI, REST and MCP at http://localhost:8787 with the admin token `local-admin`.

Build the web app once first:

```bash
cd harness && npm ci && (cd web && npm ci && npm run build) && cd .. && ./dev.sh
```

The server reads `harness/.env` (see `harness/.env.example`). The web UI has six screens:
- **Agent**: run the agent and watch its steps;
- **Terminal**: a hand-built ticket with a live gate rail;
- **Portfolio**;
- **Strategy Lab**;
- **Mandate**: the kill switch, approvals and memory, with the admin token;
- **Audit**: every decision in order, with the checks it passed or failed.

## Checks

```bash
cd harness && npm test                      # unit, gate and CLI tests (fork-only cases skip without anvil)
cd harness && npm run typecheck
cd harness/web && npx tsc --noEmit -p . && node --test "src/**/*.test.ts"   # web type check and unit tests
cd contracts && forge test
cd contracts && MAINNET_RPC_URL=https://eth.drpc.org forge test --match-path 'test/*Fork.t.sol'
```

With `dev.sh` running, the scripted end-to-end demo (no model needed):

```bash
cd harness && HARNESS_URL=http://localhost:8787 ADMIN_TOKEN=local-admin node scripts/demo.ts
```

## Host it

`harness/Dockerfile` builds the web app and a runtime that boots the fork, deploys and serves, all in one container. Build it from the repo root:

```bash
docker build -f harness/Dockerfile -t mandate-harness .
```

Pass these as environment variables: `MAINNET_RPC_URL` (archive-capable), `ADMIN_TOKEN`, `AGENT_TOKEN` and any model keys.

## Layout

`harness/` is the npm package `mandate-harness`: the server, the `mandate` CLI, the SDK, the simulator and the web app.

- `harness/src/cli/`: the `mandate` command (modes, slash commands, installer, doctor, fork, backtest).
- `harness/src/core/`: action types, the mandate schema, the gate pipeline, the portfolio, lending and perp maths, the deployment file and EVM handle types.
- `harness/src/sdk/`: the plugin API (`defineVenue`, kits, loader, conformance tests).
- `harness/src/venues/`: the built-in Uniswap v4, Aave v3, Aave v4 and Hyperliquid venues, and the registry that wires them.
- `harness/src/host/`: the `~/.mandate` home directory, the runtime the CLI modes share, and `createTradingSession`.
- `harness/src/server.ts` and `harness/src/server/`: the web server (REST, MCP, the web UI) and its parts: env config, chain clients, the audit feed, admin actions, the demo, ENS.
- `harness/src/security/`: sanitiser, markers, memory, approvals (and approval links), secrets, pinning, evals.
- `harness/src/agent/`: per-family prompts, providers, tools, the run loop, conversation history.
- `harness/src/sim/`: engine, sim venues, data, scenarios, metrics, strategies, Black-Scholes.
- `harness/src/watch/`: watch mode triggers, budget and market reader. `harness/src/notify/`: webhook, Telegram and Slack notices. `harness/src/eval/`: the replay benchmark.
- `harness/templates/`: venue scaffolds. `harness/examples/`: a Compound v3 venue.
- `harness/web/`: the React app.
- `contracts/`: the Foundry project (hook, router, liquidity router, account, ERC-7579 module, health check, registry).
- `docs/`: [CLI](docs/CLI.md), [extensions](docs/EXTENSIONS.md), [venues](docs/VENUES.md), the build plans and research.
