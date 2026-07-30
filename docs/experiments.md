# Experiments and worker lifecycle

Experiments are durable, bounded research jobs over an immutable strategy
version and an explicitly selected market-data snapshot. They support
single-period parameter sweeps and chronological rolling or expanding
walk-forward validation. They do not make statistical significance or future
performance claims.

## Immutable experiment spec

`ExperimentSpec` version 1 hashes the exact strategy source/AST identities,
market snapshot ID/hash/dataset metadata, starting cash, parameter grid,
objective, constraints, validation windows, cost profiles, risk-free rate,
tie-breaker, and resource limits. Preview and launch call the same spec builder.
The launch request stores the immutable spec plus the normalized original
request.

Selection objectives are total return, excess return versus the separately
labeled buy-and-hold benchmark, Sharpe ratio, or Calmar ratio. Stable ranking is
eligible candidates first, descending objective, then canonical parameter JSON.

## Worker lifecycle

One worker thread runs one experiment at a time:

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled: cancel before start
  running --> cancelling: cancel request
  cancelling --> cancelled: between evaluations
  running --> completed: durable result/report
  running --> failed: structured worker/service error
  running --> queued: process restart recovery
```

The service persists each child evaluation as it arrives and updates compact
progress between evaluations. Cancellation is cooperative at evaluation
boundaries. On startup, an interrupted `running` job is reset to `queued`, its
partial evaluations are removed, and `recoveryCount` increments so the same
immutable spec can restart deterministically. Jobs already cancelling are
finished as cancelled. The service never runs multiple in-process workers
concurrently.

## Compact polling and child evaluation access

`GET /api/experiments/:id/status` selects only compact state/progress/failure
columns. It excludes the result, report, request, and child evaluation payloads.
The browser polls this endpoint and fetches the full completed result/report
once after a terminal state.

Child summaries use
`GET /api/experiments/:id/evaluations?page=1&limit=25&role=&fold=`. Page size is
1–100. Summary queries exclude `result_json`, fills, orders, trades, and
histories. A child detail is loaded only from
`GET /api/experiments/:id/evaluations/:evaluationId`. Requests for
`?evaluations=full` on the parent are rejected with
`EXPERIMENT_EVALUATIONS_MUST_BE_PAGINATED`.

Tests insert 1,000 large child evaluations and assert a compact status under
2,000 serialized characters, a 25-item page under 25,000, and no summary query
that selects `*` or `result_json`.

## Warning attribution

Every robustness warning has an explicit `scope`:

- `selected-result`: the selected sweep winner;
- `aggregate-out-of-sample`: combined walk-forward validation evidence;
- `locked-test`: the final untouched test;
- `fold-training`, `fold-validation`, or `fold-cost-stress`: one named fold;
- `individual-candidate`: a non-selected candidate, retained only with that
  candidate's evidence;
- `experiment-protocol`: design limitations such as no locked test.

Top-level sweep warnings include only the selected result and protocol. Losing
candidate warnings cannot leak onto the winner without their individual scope.
The UI prints the scope label before the warning code and evidence.

## Metrics and interpretation

Each child and aggregate result can include total/annualized return,
buy-and-hold and excess return, annualized volatility, Sharpe, Sortino, maximum
drawdown and duration, Calmar, fill count, completed round trips, win rate,
average win/loss, payoff ratio, profit factor, exposure, turnover, average
holding period, fees, modeled slippage, ending equity, return observation count,
and periods per year.

Annualized and risk-adjusted metrics require at least 20 finite per-bar returns.
Undefined values remain `null`: they are never converted to zero. `fillCount`
counts executions; `completedRoundTrips` counts closed buy/sell pairs. Cost
stress executes the selected parameters under the conservative profile; it is
not included in training selection.

Walk-forward selection uses training bars only. The immediately following
validation window is not visible to selection. An optional final locked-test
range is held outside every training and validation fold. Mutation tests prove
that later validation/locked bars cannot change an earlier training selection
or its signals.

## Reproduction and snapshots

The parent spec pins a market snapshot hash. Every child stores a range hash
for the exact ordered subset it used. Reproducing a child rebuilds that exact
range from the parent snapshot and checks the hash before running. Reproducing
the parent creates a new experiment pointing to the original immutable spec
inputs; IDs and timestamps change, while leaderboard evidence, metrics, fills,
and histories remain deterministic at pinned engine/language versions.

## Limits

| Resource | Maximum |
| --- | ---: |
| Parameter values per dimension | 100 |
| Candidate combinations | 200 |
| Walk-forward folds | 20 |
| Bars in one experiment snapshot | 20,000 |
| Total child evaluations | 1,000 |
| Evaluation summary page | 100 |
| Experiments returned by list | 100 |

The preview reports candidates, folds, total evaluations, chronological ranges,
and locked-test range before launch. Excessive grids, bars, or evaluations fail
with stable validation codes.

## HTTP API

| Method and path | Purpose |
| --- | --- |
| `POST /api/experiments/preview` | Validate and preview a spec; requires `marketDataSnapshotId`. |
| `POST /api/experiments` | Persist and queue the immutable spec. |
| `GET /api/experiments?limit=&state=` | Compact research log. |
| `GET /api/experiments/:id/status` | Compact polling response. |
| `GET /api/experiments/:id` | Completed result/spec without child payloads. |
| `GET /api/experiments/:id/evaluations` | Filtered, bounded child summaries. |
| `GET /api/experiments/:id/evaluations/:evaluationId` | One child detail. |
| `POST /api/experiments/:id/evaluations/:evaluationId/reproduce` | Exact child backtest. |
| `POST /api/experiments/:id/cancel` | Cooperative cancellation. |
| `GET /api/experiments/:id/report` | Structured and Markdown report. |
| `POST /api/experiments/:id/reproduce` | Queue an exact parent reproduction. |
| `POST /api/experiments/compare` | Compare two or more completed experiments. |

## CLI

```powershell
npm run experiment -- capabilities
npm run experiment -- preview --spec-file .\experiment.json
npm run experiment -- create --spec-file .\experiment.json
npm run experiment -- run --spec-file .\experiment.json --timeout-ms 120000
npm run experiment -- list --limit 20 --state completed
npm run experiment -- status --experiment-id EXPERIMENT_ID
npm run experiment -- evaluations --experiment-id EXPERIMENT_ID --page 1 --limit 25
npm run experiment -- evaluation --experiment-id EXPERIMENT_ID --evaluation-id eval_00001
npm run experiment -- report --experiment-id EXPERIMENT_ID --format markdown
npm run experiment -- snapshot-verify --snapshot-id SNAPSHOT_ID
npm run experiment -- evaluation-reproduce --experiment-id EXPERIMENT_ID --evaluation-id eval_00001
npm run experiment -- reproduce --experiment-id EXPERIMENT_ID --wait true
npm run experiment -- compare --experiment-ids '["EXP_1","EXP_2"]'
```

`status` is compact. `results` never embeds child evaluations; use
`evaluations` and `evaluation` explicitly.

## Known limitations

- Grid search and walk-forward validation expose sensitivity and chronological
  separation; they do not correct for multiple testing or prove significance.
- A locked test can still be overfit if a human repeatedly observes it and
  redesigns the strategy.
- The worker is deliberately single-process and single-concurrency. There is no
  distributed queue, priority scheduling, or cross-host lease.
- Execution remains the simplified long-only reference engine described in the
  architecture document.
