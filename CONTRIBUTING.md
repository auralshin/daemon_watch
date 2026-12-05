# Contributing to Mandate

Thanks for helping. This guide is short on purpose: how to set up, what to run before a pull request, and the few rules the code depends on.

## Set up

You need Node 24 or newer. For the contracts and the local fork you also need [Foundry](https://getfoundry.sh) (`forge`, `anvil`, `cast`).

```bash
git clone --recurse-submodules <this repository>
cd harness && npm ci
cd web && npm ci
```

## Run it

Paper mode needs no venue keys and no Foundry. From the repository root:

```bash
alias mandate="node $PWD/harness/src/cli/main.ts"
mandate init
mandate login anthropic     # or openai, or oss for any OpenAI-compatible server
mandate
```

The full stack on a local mainnet fork (contracts, server, web UI on http://localhost:8787):

```bash
cd harness/web && npm run build && cd ../.. && ./dev.sh
```

While you work on the web app, run `npm run dev` in `harness/web` for hot reload.

## Checks before a pull request

Run the ones for the part you changed. All of them must pass.

```bash
cd harness && npm run typecheck && npm test
cd harness/web && npx tsc --noEmit -p . && node --test "src/**/*.test.ts" && npm run build
cd contracts && forge test
```

Fork tests for the contracts need an archive RPC:

```bash
cd contracts && MAINNET_RPC_URL=https://eth.drpc.org forge test --match-path 'test/*Fork.t.sol'
```

## Where code goes

`harness/src` is layered. A file may import code from its own folder or from a folder earlier in this list, never from a later one (`import type` is allowed in any direction):

1. `security/`: sanitiser, secrets, approvals, memory.
2. `core/`: action types, the mandate, the gate pipeline, the portfolio.
3. `sdk/`: the plugin API.
4. `venues/`, `notify/`, `agent/`.
5. `sim/`, `watch/`.
6. `eval/`.
7. `host/`: the home directory and the runtime the CLI and the server share.
8. `server.ts` and `server/`: the web server.
9. `cli/`: the `mandate` command.

`harness/web/src` follows the same idea: `api/` (server calls and types), `domain/` (trading logic, no React), `lib/` (generic helpers), `ui/` (shared building blocks), `components/` (shared by two or more screens), `screens/<name>/`. A screen never imports from another screen.

## Rules the code depends on

- **Every action goes through the pipeline.** Nothing is signed or sent outside the eight gates. The model never builds a transaction.
- **Fail closed.** If a check cannot get its data, a risk-increasing action is rejected. Risk-reducing actions (repay, reduce-only, withdraw when debt-free) stay open.
- **Text from outside is untrusted.** Model output, venue errors, ENS records and research text go through the sanitiser before they reach a prompt, the feed or the screen.
- **No secrets in code, logs or test fixtures.** The keys in `dev.sh` are anvil's public test keys and only ever sign on the local fork.
- **A bug fix starts with a failing test.** Write the test, see it fail, then fix.
- **Small changes.** One idea per pull request. Do not reformat or rename nearby code.
- **TypeScript runs without a build step** (Node type stripping): no enums, no parameter properties, and imports end in `.ts`.

## Adding a venue

Venues are plugins. Start from a template and run the conformance tests:

```bash
mandate venue new my-venue --kind spot      # or lending, or perp
```

See [docs/VENUES.md](docs/VENUES.md) and [docs/EXTENSIONS.md](docs/EXTENSIONS.md).

## Pull requests

- Say what changed and how you tested it.
- If you changed a command, a flag or an HTTP route, update [docs/CLI.md](docs/CLI.md) in the same pull request.
- If you changed a contract, run `npm run abi` in `harness` so the ABI files match.

## Security issues

Please do not open a public issue for a way around the mandate or a leaked secret. Use GitHub's private "Report a vulnerability" form on this repository.
