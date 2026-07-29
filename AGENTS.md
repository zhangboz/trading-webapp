# Coding-agent contract

This repository is a local, single-user paper-trading and research application.
It has no live-broker or real-money execution path. Coding agents should use the
root `lab` command as the stable automation interface and treat the browser as
the human inspection surface.

## Start here

Use Node.js 22 or newer. After installing dependencies, run the side-effect-free
discovery commands and the isolated acceptance check:

```text
npm ci
npm --silent run lab -- doctor
npm --silent run lab -- manifest
npm --silent run lab -- version
npm --silent run lab -- smoke
```

If `npm` is not on `PATH` in Codex Desktop, use workspace dependency discovery
to obtain the bundled Node.js path, then invoke the same registry directly as
`<NODE_PATH> server/lab-cli.js doctor` (and likewise for every other command).
This is a runtime fallback only; `manifest` remains the source of truth and no
application source inspection is required.

`manifest` is the machine-readable source of truth for groups, actions, option
types, mutation and network requirements, output contracts, and exit codes.
Use `help` for concise usage. The command groups are `dataset`, `strategy`,
`backtest`, `experiment`, `universe`, and `portfolio`.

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
- The app and CLI share native SQLite in WAL mode. A confirmed CLI mutation may
  safely use `data/trading.db` while the localhost server is running; keep
  transactions short and handle a busy/locked response as a failed action
  instead of retrying indefinitely. Refresh the human UI to see committed state.
- For isolated research that should reuse the app's immutable market-data
  catalog, combine `--db ABSOLUTE_RESEARCH_PATH` with
  `--catalog-db ABSOLUTE_CATALOG_PATH`. Catalog records are attached read-only;
  research runs and experiments are written only to `--db`. Use the same pair
  for the entire journey.
- On a fresh checkout with no shared database, initialize deterministic schemas,
  built-in strategies, and synthetic demo data with
  `npm --silent run lab -- bootstrap --yes`. Bootstrap is offline, disables
  background scheduling, and must not be described as acquiring real data.
- Every state-changing action requires `--yes`. Inspect or validate first, and
  state exactly what will be persisted. Some previews and `universe plan`
  persist a review artifact and are therefore also marked as mutations in
  `manifest`.
- `doctor`, `manifest`, `help`, and `version` are side-effect-free.
  Database-backed read commands open the selected database read-only and do not
  persist seed rows, timestamps, migrations, or other bytes.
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
2. If shared state is missing, bootstrap it. The localhost server may remain
   running during confirmed shared CLI mutations.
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
required. Add `--catalog-db ABSOLUTE_PATH_TO_SHARED_DB` when isolated work should
read the shared immutable market-data catalog. Use the same paths for every
command in one journey.

## Named-universe and panel research

The built-in `cross-asset-etf-core-v1` universe has 15 research members:
SPY, QQQ, IWM, VTI; EFA, EEM; TLT, SHY, TIP; AGG, LQD, HYG; and GLD, DBC,
VNQ. BIL is an optional support series and cash-proxy context, not a research
member or a silently accrued cash return. All universe evidence must retain its
Tiingo EOD, provider-adjusted, daily provenance; never fill a missing member
with demo data.

Plan and review an acquisition before allowing network access:

```text
npm --silent run lab -- universe list
npm --silent run lab -- universe show --universe-id cross-asset-etf-core-v1
npm --silent run lab -- universe plan --universe-id cross-asset-etf-core-v1 --from 2010-01-01 --to 2026-07-28 --mode cache-first --yes
npm --silent run lab -- universe acquire --plan-id PLAN_ID --yes --allow-network
npm --silent run lab -- universe verify --snapshot-id UNIVERSE_SNAPSHOT_ID
```

`universe plan` is offline but persists the exact reviewed plan, so it requires
`--yes`. `universe acquire` is resumable and requires both gates. Do not acquire
when its returned guard, projected request/byte budget, or coverage checks reject
the plan; the built-in hard ceilings are 16 projected upstream calls and
64 MiB of projected response data.

Use `panel-walk-forward` only with a preregistered `--hypothesis` and
`--decision-rule`; both are part of the immutable spec identity. Defaults are
756 training, 252 validation, 252 step, and 504 locked-test common daily
sessions, with baseline selection costs and conservative stress costs. Hard
caps are 20 candidates, 12 folds, and 5,000 member evaluations. Selection
maximizes category-balanced median excess return, then prefers broader benchmark
wins, lower category-balanced drawdown, and canonical parameter order.

Report panel breadth and category/member excess returns, locked-test evidence,
drawdown and Sharpe risk, parameter stability, cost sensitivity, warnings, and
provenance. These cross-sectional medians summarize separate member backtests;
they are not a portfolio return or an investment recommendation.

## Verification

For application changes, run the smallest relevant test first, then:

```text
npm test
npm run build
npm --silent run lab -- smoke
```

Do not claim completion if required checks failed. Report the failing command,
exit code, and concise error without exposing environment values.
