# Programmable Strategy Workbench architecture v4

This decision record defines the safety, versioning, execution, persistence, experiment-worker, market-data, and replacement seams for the programmable research foundation. New runs use `recordVersion: 3`; older tables, endpoints, CLI behavior, and historical records remain readable through additive, repeatable migrations.

## Safety boundary

Strategy source is Trading DSL v1, not JavaScript/Python and not text evaluated by a general-purpose runtime. `strategyLanguage.js` performs line-oriented parsing, expression lexing/parsing, symbol and type checking, window/future-access validation, and resource accounting. Successful compilation emits a canonical `StrategyProgram` AST, exact UTF-8 source SHA-256, canonical-AST SHA-256, parameter schema, warmup requirements, and resource metadata.

`strategyInterpreter.js` evaluates only fixed AST node kinds and a closed built-in set. There is no `eval`, `Function`, `vm`, dynamic module loading, shell, filesystem, network, clock, random source, reflection, or host-object escape in the language path. Compile-time source/line/node/depth/symbol/window limits and runtime per-bar work limits bound resource consumption. Future access is impossible through identifiers and explicitly rejected for negative `lag`/`ref` offsets.

This is defense by construction for the strategy language, not a general sandbox. Server dependencies and administrator-authored application code retain normal Node.js authority. If general-purpose research engines are added later, they must execute out of process with pinned dependencies and OS/container resource controls.

## Durable contracts

- **StrategyVersion**: immutable `(id, version)` record containing exact source, language and language version, canonical AST JSON, source and AST hashes, parameter schema, status, diagnostics, metadata, and timestamps. Re-saving identical bytes is idempotent; different bytes for an existing identity are a conflict.
- **BacktestRun**: durable state machine `queued -> running -> completed|failed`. It contains settings, normalized parameters, engine identity/version, exact strategy source/language/AST/hash snapshot, execution settings, data snapshot metadata, metrics or structured failure, timestamps, and optional reproduction origin.
- **PortfolioBacktestRun**: a separate durable `queued -> running -> completed|failed` record for multi-asset research. It snapshots the normalized target-weight schedule, constraints, execution profile, every constituent market-data snapshot ID/hash, their combined manifest hash, portfolio histories, fills, and optional reproduction origin.
- **MarketBar**: `{ contract, version, symbol, timestamp, timeframe, open, high, low, close, volume, source, provenance }`. Identity is `(symbol, timeframe, timestamp, source)`. Timestamp is an ISO-8601 instant and timeframe is explicit.
- **MarketDataIngestion**: versioned provider result containing the normalized request and bars, provider identity/version/kind, retrieval time, requested and available ranges, timezone/session assumptions, adjustment status, provider-specific dataset identity, raw payload hash, metadata, and parse issues.
- **MarketDataset**: mutable catalog pointer with an append-only sequence of immutable revisions. A revision owns normalized bars, quality evidence, provider identity, and a content-addressed snapshot ID/hash. Refresh moves only the current pointer; it never rewrites an older revision.
- **MarketDataSnapshot**: canonical ordered bars compressed into durable storage and addressed by SHA-256. Dataset/provider/adjustment/retrieval/quality metadata are attached additively without changing the content identity.
- **ExperimentSpec**: immutable hash of strategy source/AST identity, selected market snapshot/hash, grid, objective, validation windows, constraints, cost profiles, risk-free rate, stable tie-breaker, and limits.
- **Experiment**: durable state machine with compact progress, result/report, failure, cancellation/recovery timestamps, and separately stored child evaluations.
- **Fill**: ordered execution record with order ID, side, completed-bar signal timestamp, next-open execution timestamp, quantity, price, notional, fee breakdown, cash/position after, and realized P&L. `fillCount` is not a count of completed trades; `completedRoundTrips` is reported separately. The deprecated `trades` alias remains for v1 consumers.
- **Report v3**: machine-readable source snapshot, strategy/settings, engine, exact dataset/snapshot identity, market-data provenance, metrics, benchmark, assumptions, orders, fills, histories, and equivalent Markdown.

## Execution flow

```mermaid
flowchart LR
  S["Exact DSL source"] --> C["Compiler + canonical AST"]
  C --> V["Immutable strategy version"]
  V --> R["Run snapshot"]
  B["Normalized completed bars"] --> R
  R --> I["Deterministic interpreter"]
  I --> E["Reference accounting engine"]
  E --> F["Ordered fills + histories + metrics"]
  F --> P["Durable JSON + Markdown report"]
```

The application service owns validation, immutable versioning, explicit snapshot selection, run state transitions, persistence, and report generation. The provider registry, session calendar, quality pipeline, and dataset service own ingestion before the engine sees a bar. The interpreter owns strategy expression semantics. The reference engine owns pending orders, next-bar-open fills, fees, whole-share long-only accounting, risk exits, and histories. HTTP, CLI, browser, experiment workers, and reproduction call these same service paths.

Signals are evaluated only after a bar is complete and fill at the following bar open. No pending signal is filled beyond the requested data. An open final position is marked to the final close. The separately calculated buy-and-hold benchmark buys at the first bar open; reports state this timing difference explicitly.

## Reproducibility and integrity

A completed run snapshots exact source bytes, language version, canonical AST and hashes, normalized parameters, engine ID/version, starting cash, fee settings, symbol, timeframe, requested/available dates, ordered market-data identity/provenance, and assumptions. Before execution, saved source is recompiled and its hashes are checked against persistence. Reproduction compiles and executes the stored run snapshot rather than reading a mutable editor or only a strategy name.

Determinism is defined at a pinned engine/language version and identical ordered input bars. Persistence timestamps and new run IDs differ; source hashes, AST hashes, dataset/snapshot hashes, fills, metrics, and histories must match. Tests cover same-input repeats, source/cache mutation, snapshot reproduction, and experiment/child reproduction.

New saved-strategy backtests and experiments require `marketDataSnapshotId`.
The selected snapshot derives symbol, timeframe, and range; contradictory
submitted fields fail with `MARKET_DATA_SNAPSHOT_SELECTION_MISMATCH`. Results
always expose dataset ID (when dataset-backed), snapshot ID, and content hash.

## Normalized data and migration

Schema migration is additive and repeatable. Legacy daily cache rows with no provenance receive exact midnight-UTC timestamps, `timeframe = "1d"`, and explicit `legacy-daily-cache` migration provenance. A non-daily row is never mislabeled as migrated daily data; unattributed non-daily rows receive distinct normalization provenance. All new writers should supply exact timestamp, explicit timeframe, source, and retrieval/dataset provenance.

Daily queries request `1d`, so minute records cannot change daily charts or backtests. The CSV adapter supports `1d` and `1m`; the optional Tiingo EOD adapter supports `1d` only. No adapter resamples daily bars into minutes. Full provider/calendar/quality/persistence contracts are documented in [Market Data Foundation v4](market-data-foundation-v4.md).

The quality pipeline rejects invalid OHLCV, relationships, identities,
timestamps, symbol/timeframe mismatches, duplicates/conflicts, and session
misalignment. Missing bars and incomplete minute sessions remain visible
warnings; no component fabricates replacements. The pinned US-equity calendar
distinguishes closed-market dates from actual gaps and applies New York DST and
early-close duration before producing canonical UTC timestamps.

## Experiment execution and worker lifecycle

One in-process worker thread consumes queued experiments in creation order. It
loads the immutable spec and market snapshot, verifies their hash relationship,
executes child evaluations sequentially, persists each child, and sends bounded
progress messages. Cancellation sets a shared flag and becomes terminal between
evaluations. A process restart resets interrupted work to queued, removes its
partial child rows, and increments a recovery counter.

Status polling selects a fixed compact column list and never loads `result_json`
or child rows. Parent result responses never embed child evaluations. Summary
pages select only identity/role/fold/parameters/profile/data/metrics/warnings and
are limited to 1–100 items; fills and histories require one explicit child
detail request. A 1,000-evaluation regression test enforces bounded response
sizes and query columns.

Warning scopes are part of the result contract. The winner exposes only
`selected-result` and `experiment-protocol` warnings; aggregate, locked-test,
fold, and individual-candidate evidence retain their own scopes. See
[Experiments and worker lifecycle](experiments.md) for the state machine, API,
CLI, metrics, limits, and interpretation.

## Metrics contract

The engine reports total and annualized return, buy-and-hold and excess return,
annualized volatility, Sharpe, Sortino, maximum drawdown and duration, Calmar,
fills, completed round trips, win rate, average win/loss, payoff ratio, profit
factor, exposure, turnover, holding period, fees, modeled slippage, ending
equity, observation count, and periods per year. Undefined statistics remain
`null`. Annualized/risk-adjusted values require 20 finite per-bar returns.

`fillCount`/the deprecated `tradeCount` alias count executions; a completed
round trip normally contains a buy and a sell fill. Benchmark timing is the
first bar open, whereas DSL signals cannot fill before the next bar open.

## External engine seam

A future adapter accepts a run snapshot and ordered normalized bars and returns ordered orders/fills, position/cash/equity/drawdown histories, metrics, benchmark or benchmark inputs, assumptions, and structured failures. It must persist its engine ID/version and disclose semantic differences. Adapter processes should be isolated and dependency versions pinned.

See [the framework research brief](framework-research.md) for LEAN, NautilusTrader, Backtrader, and vectorbt. The local interpreter remains the conformance reference. Fixtures must test signal timing, warmup, sizing, fees, risk exits, final-position treatment, and stable ordering before another engine's output is presented as comparable.

## Multi-asset portfolio adapter

Trading DSL v1 remains intentionally single-asset. Multi-asset research uses a
separate `scheduled-target-weights` adapter exposed through the Portfolio
rotation workbench and `/api/portfolio-backtests`.

A strategy producer (including an offline model) supplies an optional initial
test allocation plus dated decisions shaped as `{ signalDate, reason,
targetWeights, metadata }`. `CASH` is an explicit target; omitted universe
symbols target zero. Security and cash weights must sum to one. The adapter
enforces long-only weights, maximum positions, maximum ticker concentration,
minimum cash, and an optional per-rebalance turnover cap.

Each constituent is pinned by its own immutable market-data snapshot. The engine
uses only the exact timestamp intersection across all constituents, schedules a
decision after that common bar completes, and executes at the next common open.
It sells before buying, uses whole shares, never borrows cash, applies the same
cost profiles as the single-asset engine, and reports target-vs-actual weight
drift caused by whole shares and costs. Reports include per-symbol fills,
rebalance history, allocations, cash, positions, equity, drawdown, an
equal-weight buy-and-hold benchmark, and exact reproduction identifiers.

This is an adapter boundary for model output, not an in-process model runtime.
It makes a prediction schedule testable without granting strategy code network,
filesystem, or arbitrary-code access.

## HTTP and CLI boundaries

HTTP handlers parse transport values and wrap versioned responses; application
services own validation and behavior. `dataset-cli.js`, `strategy-cli.js`,
`backtest-cli.js`, and `experiment-cli.js` use those same services against the
same database. Dataset commands expose provider capabilities, preview/import/
ingest, list/status/details, quality, refresh, snapshot creation, and
verification. Strategy and experiment launch commands accept an explicit
snapshot ID. Experiment status and evaluation paging remain compact in the CLI
as well as HTTP.

Provider ingestion is capped at 250,000 bars and CSV at 5 MiB. Experiment grids
are capped at 100 values per parameter, 200 candidates, 20 folds, 20,000 bars,
and 1,000 total evaluations. Evaluation pages are capped at 100. DSL compile
and runtime limits remain documented in [Trading DSL v1](strategy-language-v1.md).

## Compatibility and intentionally deferred work

The v1 `strategy_definitions` table, `POST /api/backtests`, report endpoints, and `npm run backtest` remain. The legacy SMA request is translated to the immutable seeded `sma-crossover` v1 source and follows the same interpreter/engine path; `--snapshot-id` selects the explicit v4 path. Historical v1/v2 run rows remain queryable, including rows that lack an exact dataset ID.

Live brokers, real-money execution, shorts, leverage, options, news, model calls, MCP, live strategy execution, production exchange simulation, liquidity/partial fills, taxes, corporate actions, and arbitrary Python/JavaScript strategies are intentionally deferred. Multi-asset target-weight backtests are supported by the separate portfolio adapter, not Trading DSL v1. UI or API wording must not imply the deferred capabilities.
