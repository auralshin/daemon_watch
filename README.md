<div align="center">

<img src="assets/logo.png" alt="Daemon Watch" width="160" />

<h1>Daemon's Watch</h1>

<p>
  <strong>A bounded autonomous trading agent harness with on-chain and off-chain policy enforcement.</strong>
</p>

<p>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A524-10B981?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Foundry-Solidity-06B6D4?style=for-the-badge" alt="Foundry & Solidity" />
  <img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20REST-0F172A?style=for-the-badge" alt="MCP & REST" />
  <img src="https://img.shields.io/badge/Guard-8%20Gates-10B981?style=for-the-badge" alt="8-Gate Pipeline" />
</p>

<p>
  <code>Schema</code> &rarr;
  <code>Rate Limit</code> &rarr;
  <code>Policy</code> &rarr;
  <code>Risk</code> &rarr;
  <code>Build</code> &rarr;
  <code>Simulate</code> &rarr;
  <code>Submit</code> &rarr;
  <code>Reconcile</code>
</p>

<p>
  <a href="#quick-start">Quick Start</a> &nbsp;&bull;&nbsp;
  <a href="#environments">Environments</a> &nbsp;&bull;&nbsp;
  <a href="#eight-gate-pipeline">Eight Gates</a> &nbsp;&bull;&nbsp;
  <a href="#cli-commands">CLI</a> &nbsp;&bull;&nbsp;
  <a href="#on-chain-guards">Contracts</a> &nbsp;&bull;&nbsp;
  <a href="#venue-plugin-sdk">SDK</a> &nbsp;&bull;&nbsp;
  <a href="#web-ui--docker">Web UI</a>
</p>

</div>

---

The model never holds private keys and never constructs raw transactions. It can only propose typed actions (`swap`, `supply`, `borrow`, `order`, etc.), each of which must pass an eight-gate validation, risk, simulation, and reconciliation pipeline in code before anything is signed or submitted.

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>&#x1F6E1;&#xFE0F; Eight-Gate Execution</h3>
      <p>Every action from the agent, CLI, MCP, RPC, web ticket, or simulator passes deterministic schema, rate-limit, policy, risk, build, simulation, submit, and reconcile checks.</p>
    </td>
    <td width="33%" valign="top">
      <h3>&#x26D3;&#xFE0F; On-Chain Guardrails</h3>
      <p>Foundry smart contracts enforce daily USD caps, health-factor floors, timelocked policy changes, session-key allow-lists, and an on-chain kill switch.</p>
    </td>
    <td width="33%" valign="top">
      <h3>&#x1F9E9; Multi-Mode &amp; Extensible</h3>
      <p>Ships with an interactive terminal UI, HTTP/SSE server, React console, stdio/HTTP MCP server, historical simulator, and typed <code>spot</code> / <code>lending</code> / <code>perp</code> venue SDK.</p>
    </td>
  </tr>
</table>

---

## Quick Start

Requires **Node.js 24+** (and [Foundry](https://getfoundry.sh) for EVM contracts and the local mainnet fork).

```bash
cd harness && npm ci
alias mandate="node $PWD/src/cli/main.ts"

mandate init                 # creates ~/.mandate with paper mode and a conservative mandate
mandate login anthropic      # or: openai | oss (for OpenAI-compatible endpoints)
mandate doctor               # verifies config, keys, mandate, venues, and model access
mandate                      # starts the interactive terminal session
```

Single-shot execution without the interactive TUI:

```bash
mandate -p "show my portfolio"
mandate -p "rebalance 10% into ETH" --mode json
```

---

## Environments

<table>
  <thead>
    <tr>
      <th align="left">Mode</th>
      <th align="left">Behaviour</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><code>paper</code> <em>(default)</em></td>
      <td>Hyperliquid live prices with simulated fills. Requires no venue keys or Foundry.</td>
    </tr>
    <tr>
      <td><code>fork</code></td>
      <td>Local Anvil fork of Ethereum mainnet running Aave v3, Aave v4, Uniswap v4, and the on-chain guard contracts (<code>mandate fork up</code>).</td>
    </tr>
    <tr>
      <td><code>live</code></td>
      <td>Uses your configured keys (<code>~/.mandate/auth.json</code>, mode <code>0600</code>). Hyperliquid runs on <strong>testnet</strong> via an API wallet; EVM venues use your session key and deployment config.</td>
    </tr>
  </tbody>
</table>

---

## Eight-Gate Pipeline

Define your policy in a single `mandate.json` file (optionally EIP-712 signed via `mandate sign`), setting portfolio-level caps (`max_drawdown_24h_pct`, `max_gross_exposure_usd`, `max_daily_turnover_usd`, `auto_approve_below_usd`, `max_actions_per_minute`) and per-venue limits.

<table>
  <thead>
    <tr>
      <th align="center">#</th>
      <th align="left">Gate</th>
      <th align="left">Purpose</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><strong>1</strong></td>
      <td><strong>Schema</strong></td>
      <td>Rejects hidden characters, unknown fields, and malformed addresses or decimals.</td>
    </tr>
    <tr>
      <td align="center"><strong>2</strong></td>
      <td><strong>Rate limit</strong></td>
      <td>Enforces per-caller action budgets (taking, quoting, risk-reducing).</td>
    </tr>
    <tr>
      <td align="center"><strong>3</strong></td>
      <td><strong>Policy</strong></td>
      <td>Checks expiry, kill switch, venue block, asset/market allow-lists, and pinned account destinations.</td>
    </tr>
    <tr>
      <td align="center"><strong>4</strong></td>
      <td><strong>Risk</strong></td>
      <td>Checks venue &amp; portfolio limits, exposure, 24h turnover, and drawdown breaker; holds actions above <code>auto_approve_below_usd</code> for human approval. Fails closed on missing data.</td>
    </tr>
    <tr>
      <td align="center"><strong>5</strong></td>
      <td><strong>Build</strong></td>
      <td>Constructs the deterministic transaction or venue order inside the harness.</td>
    </tr>
    <tr>
      <td align="center"><strong>6</strong></td>
      <td><strong>Simulate</strong></td>
      <td>Pre-simulates execution (<code>eth_call</code> on EVM, order-book check on Hyperliquid).</td>
    </tr>
    <tr>
      <td align="center"><strong>7</strong></td>
      <td><strong>Submit</strong></td>
      <td>Signs and broadcasts with the harness-held key, or executes a simulated fill in paper mode.</td>
    </tr>
    <tr>
      <td align="center"><strong>8</strong></td>
      <td><strong>Reconcile</strong></td>
      <td>Reads back the resulting chain or venue state to verify execution.</td>
    </tr>
  </tbody>
</table>

> Risk-reducing actions (`repay`, `cancel`, `reduceOnly` orders, and `withdraw` when a fresh read confirms zero debt) remain open when the kill switch or drawdown breaker is active so positions can always be unwound.

---

## CLI Commands

<table>
  <thead>
    <tr>
      <th align="left">Command</th>
      <th align="left">Description</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><code>mandate</code></td>
      <td>Interactive terminal UI with live gate indicators and inline <code>[y/N]</code> approvals.</td>
    </tr>
    <tr>
      <td><code>mandate -p "&lt;task&gt;"</code></td>
      <td>Single-turn run (<code>--mode json</code> for JSONL event stream).</td>
    </tr>
    <tr>
      <td><code>mandate serve [--port 8787]</code></td>
      <td>Starts the web UI, REST API, and HTTP MCP endpoint (<code>/mcp</code>).</td>
    </tr>
    <tr>
      <td><code>mandate watch</code></td>
      <td>Runs deterministic market/risk triggers and invokes the agent only when a trigger fires within daily budgets.</td>
    </tr>
    <tr>
      <td><code>mandate mcp</code></td>
      <td>MCP server over stdio (<code>get_mandate</code>, <code>get_portfolio</code>, <code>preview</code>, <code>execute</code>).</td>
    </tr>
    <tr>
      <td><code>mandate rpc</code></td>
      <td>Line-delimited JSON RPC over stdin/stdout.</td>
    </tr>
    <tr>
      <td><code>mandate backtest</code></td>
      <td>Runs built-in or extension strategies through the eight-gate simulator (<code>--strategy</code>, <code>--market</code>, <code>--days</code>, <code>--scenario</code>, <code>--synthetic</code>).</td>
    </tr>
    <tr>
      <td><code>mandate eval</code></td>
      <td>Replays market windows with prompt-injection tests across model configurations.</td>
    </tr>
    <tr>
      <td><code>mandate keys set|list</code></td>
      <td>Manages provider, venue, and EVM secrets in <code>~/.mandate/auth.json</code>.</td>
    </tr>
    <tr>
      <td><code>mandate notify</code></td>
      <td>Configures webhook, Telegram, or Slack alerts with signed approval links.</td>
    </tr>
    <tr>
      <td><code>mandate sign</code></td>
      <td>Creates an EIP-712 <code>mandate.sig.json</code> bound to chain, account, and registry.</td>
    </tr>
    <tr>
      <td><code>mandate fork up</code></td>
      <td>Boots an Anvil mainnet fork and deploys the guard contracts.</td>
    </tr>
  </tbody>
</table>

Set `MANDATE_HOME` to override the default `~/.mandate/` directory.

---

## On-Chain Guards

Located in `contracts/src/`:

<table>
  <thead>
    <tr>
      <th align="left">Contract</th>
      <th align="left">Role</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><code>MandateRegistry.sol</code></td>
      <td>Stores the active mandate hash, daily cap, and on-chain kill switch, with two-step ownership transfer and an optional timelock for policy-widening changes.</td>
    </tr>
    <tr>
      <td><code>GuardHook.sol</code><br/><code>GuardedRouter.sol</code><br/><code>GuardedLiquidityRouter.sol</code></td>
      <td>Uniswap v4 hook and routers enforcing approved pools/pairs, recipients, oracle price bands, kill switch, and daily USD caps.</td>
    </tr>
    <tr>
      <td><code>AgentAccount.sol</code><br/><code>AgentPolicyModule.sol</code></td>
      <td>Session-key execution allow-lists, pinned destinations, and ERC-7579 executor module support.</td>
    </tr>
    <tr>
      <td><code>HealthFactorCheck.sol</code></td>
      <td>Enforces minimum health factor and per-venue debt caps on Aave interactions.</td>
    </tr>
  </tbody>
</table>

---

## Venue Plugin SDK

Venues are categorized as `spot`, `lending`, or `perp`. Scaffold, test, and install custom connectors:

```bash
mandate venue new acme-lend --kind lending
mandate install ./acme-lend
mandate venue enable acme-lend
```

Plugins use `defineVenue` and a kit (`spotVenue`, `lendingVenue`, or `perpVenue`) from `mandate-harness/sdk`, plus `venueConformance` from `mandate-harness/sdk/testing`. See `harness/examples/venue-compound-v3/` for a complete example.

---

## Web UI & Docker

Build the React frontend and start the server (`http://localhost:8787`):

```bash
cd harness/web && npm ci && npm run build
cd .. && node src/cli/main.ts serve
```

Or build and run the containerized fork stack:

```bash
docker build -f harness/Dockerfile -t mandate-harness .
docker run --init -p 8787:8787 \
  -e MAINNET_RPC_URL=<archive-rpc> \
  -e ADMIN_TOKEN=<token> \
  -e AGENT_TOKEN=<token> \
  mandate-harness
```

The web UI provides six views: **Agent**, **Terminal**, **Portfolio**, **Strategy Lab**, **Mandate** (kill switch, approvals, memory), and **Audit**. Copy `harness/.env.example` to `harness/.env` to customize server settings.

---

<details>
<summary><strong>Tests, Verification &amp; Repository Layout</strong></summary>

<br/>

**Verification commands**

```bash
cd harness && npm run typecheck && npm test
cd harness/web && npx tsc --noEmit -p . && node --test "src/**/*.test.ts"
cd contracts && forge test
cd contracts && MAINNET_RPC_URL=https://eth.drpc.org forge test --match-path 'test/*Fork.t.sol'
```

**Repository layout**

- `contracts/` — Foundry project for on-chain guards (`MandateRegistry`, `GuardHook`, `AgentAccount`, `AgentPolicyModule`, `HealthFactorCheck`).
- `harness/src/` — Core pipeline (`core/`), security & sanitization (`security/`), built-in venues (`venues/`), plugin SDK (`sdk/`), simulator (`sim/`), agent loop (`agent/`), watch & notifications (`watch/`, `notify/`), evals (`eval/`), HTTP/MCP server (`server/`, `mcp.ts`), and CLI (`cli/`).
- `harness/web/` — React + Vite frontend.
- `harness/examples/` & `harness/templates/` — Compound v3 example and venue plugin scaffolds.

</details>
