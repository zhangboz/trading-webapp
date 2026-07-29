# Coding-agent contract

This repository is a local, single-user paper-trading and research application.
It has no live-broker or real-money execution path. Coding agents should use the
root `lab` command as the stable automation interface and treat the browser as
the human inspection surface.

## Start here

After installing dependencies, run the side-effect-free discovery commands and
the isolated acceptance check:

```text
npm ci
npm --silent run lab -- doctor
npm --silent run lab -- manifest
npm --silent run lab -- version
npm --silent run lab -- smoke
```

`manifest` is the machine-readable source of truth for groups, actions, option
types, mutation and network requirements, output contracts, and exit codes.
Use `help` for concise usage. The command groups are `dataset`, `strategy`,
`backtest`, `experiment`, and `portfolio`.

See [docs/agent-workflows.md](docs/agent-workflows.md) for the complete safe
workflow and required result-reporting checklist.

## Safety rules

- Never read, print, copy, overwrite, commit, or report values from `.env`.
  It may contain paid-provider credentials or an admin token.
- External acquisition is off by default. Start with local metadata,
  `dataset resolve`, an estimate, or a cache-only action. A live Tiingo action
  requires both `--yes` and `--allow-network`; do not add either unless the user
  authorized that acquisition.
- Database-backed commands use the shared `data/trading.db` by default. This is
  appropriate only when the user wants the result visible in the app. Use
  `--db ABSOLUTE_PATH` for isolated durable work. `smoke` always uses a temporary
  offline database and does not populate the shared app.
- The shared SQL.js database has exactly one writer. `doctor` reports whether
  the app server owns it. If the server is reachable, read commands are safe but
  the CLI rejects shared mutations. Stop the server cleanly, run the confirmed
  CLI mutation, then restart the server so the human UI loads the new result.
  Never write the shared database concurrently from the server and CLI.
- On a fresh checkout with no shared database, initialize deterministic schemas,
  built-in strategies, and synthetic demo data with
  `npm --silent run lab -- bootstrap --yes`. Bootstrap is offline, disables
  background scheduling, and must not be described as acquiring real data.
- Every state-changing action requires `--yes`. Inspect or validate first, and
  state exactly what will be persisted. Some dataset previews persist a review
  artifact and are therefore also marked as mutations in `manifest`.
- `doctor`, `manifest`, `help`, and `version` are side-effect-free.
  Database-backed read commands open a disposable in-memory view: compatibility
  migrations run only in memory, and no seed rows, timestamps, migrations, or
  bytes are written back to the selected database.
- Keep the server bound to localhost. Do not opt into a LAN bind or expose the
  unauthenticated single-user APIs unless the user explicitly requests it and
  accepts the security implications.
- Never describe synthetic demo prices as observed, historical, live, or real.
  If real data was requested, do not silently fall back to demo data. Report the
  returned source class, provider, adjustment status, snapshot ID, and hash.
- Treat snapshot, strategy, engine, and report hashes as evidence. Do not infer
  provenance from a ticker, filename, or plausible-looking prices.

## Canonical working pattern

1. Run `doctor` and inspect `manifest`.
2. If shared state is missing, bootstrap it; if the server owns shared state,
   stop it before a shared mutation.
3. Resolve an immutable dataset snapshot explicitly.
4. Preview or validate before any state change.
5. Pass `--yes` only for the reviewed mutation.
6. Use repeated `--set name=value` options for strategy overrides.
7. Use one `--run-id ID` per run when an action accepts multiple runs.
8. Keep default output as JSON. Request a human report with
   `--format markdown`.
9. Verify the snapshot and reproduce important results before presenting them
   as stable.

Syntax examples follow; they are not blanket authorization to mutate shared
state:

```text
npm --silent run lab -- dataset resolve --symbol SPY --timeframe 1d --source-kind demo
npm --silent run lab -- dataset resolve --symbol SPY --timeframe 1d --source-kind tiingo
npm --silent run lab -- backtest run --strategy sma-crossover --version latest --snapshot-id SNAPSHOT_ID --starting-cash 10000 --set fastPeriod=10 --set slowPeriod=30 --yes
npm --silent run lab -- backtest report --run-id RUN_ID --format markdown
npm --silent run lab -- backtest reproduce --run-id RUN_ID --yes
```

Append `--db ABSOLUTE_PATH` after the action's other options when isolation is
required. Use the same database path for every command in one journey.

## Verification

For application changes, run the smallest relevant test first, then:

```text
npm test
npm run build
npm --silent run lab -- smoke
```

Do not claim completion if required checks failed. Report the failing command,
exit code, and concise error without exposing environment values.
