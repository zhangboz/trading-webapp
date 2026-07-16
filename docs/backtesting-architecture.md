# Programmable Strategy Workbench architecture v2

This decision record defines the safety, versioning, execution, persistence, and replacement seams for the programmable backtesting foundation. New runs use `recordVersion: 2`; v1 tables, endpoints, CLI behavior, and historical records remain readable.

## Safety boundary

Strategy source is Trading DSL v1, not JavaScript/Python and not text evaluated by a general-purpose runtime. `strategyLanguage.js` performs line-oriented parsing, expression lexing/parsing, symbol and type checking, window/future-access validation, and resource accounting. Successful compilation emits a canonical `StrategyProgram` AST, exact UTF-8 source SHA-256, canonical-AST SHA-256, parameter schema, warmup requirements, and resource metadata.

`strategyInterpreter.js` evaluates only fixed AST node kinds and a closed built-in set. There is no `eval`, `Function`, `vm`, dynamic module loading, shell, filesystem, network, clock, random source, reflection, or host-object escape in the language path. Compile-time source/line/node/depth/symbol/window limits and runtime per-bar work limits bound resource consumption. Future access is impossible through identifiers and explicitly rejected for negative `lag`/`ref` offsets.

This is defense by construction for the strategy language, not a general sandbox. Server dependencies and administrator-authored application code retain normal Node.js authority. If general-purpose research engines are added later, they must execute out of process with pinned dependencies and OS/container resource controls.

## Durable contracts

- **StrategyVersion**: immutable `(id, version)` record containing exact source, language and language version, canonical AST JSON, source and AST hashes, parameter schema, status, diagnostics, metadata, and timestamps. Re-saving identical bytes is idempotent; different bytes for an existing identity are a conflict.
- **BacktestRun**: durable state machine `queued -> running -> completed|failed`. It contains settings, normalized parameters, engine identity/version, exact strategy source/language/AST/hash snapshot, execution settings, data snapshot metadata, metrics or structured failure, timestamps, and optional reproduction origin.
- **MarketBar**: `{ contract, version, symbol, timestamp, timeframe, open, high, low, close, volume, source, provenance }`. Identity is `(symbol, timeframe, timestamp, source)`. Timestamp is an ISO-8601 instant and timeframe is explicit.
- **Fill**: ordered execution record with order ID, side, completed-bar signal timestamp, next-open execution timestamp, quantity, price, notional, fee breakdown, cash/position after, and realized P&L. `fillCount` is not a count of completed trades; `completedRoundTrips` is reported separately. The deprecated `trades` alias remains for v1 consumers.
- **Report v2**: machine-readable source snapshot, strategy/settings, engine, market-data provenance, metrics, benchmark, assumptions, orders, fills, histories, and equivalent Markdown.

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

The application service owns validation, immutable versioning, normalized data loading, run state transitions, snapshots, persistence, and report generation. The interpreter owns strategy expression semantics. The reference engine owns pending orders, next-bar-open fills, fees, whole-share long-only accounting, risk exits, and histories. HTTP, CLI, browser, and reproduction all call this same service path.

Signals are evaluated only after a bar is complete and fill at the following bar open. No pending signal is filled beyond the requested data. An open final position is marked to the final close. The separately calculated buy-and-hold benchmark buys at the first bar open; reports state this timing difference explicitly.

## Reproducibility and integrity

A completed run snapshots exact source bytes, language version, canonical AST and hashes, normalized parameters, engine ID/version, starting cash, fee settings, symbol, timeframe, requested/available dates, ordered market-data identity/provenance, and assumptions. Before execution, saved source is recompiled and its hashes are checked against persistence. Reproduction compiles and executes the stored run snapshot rather than reading a mutable editor or only a strategy name.

Determinism is defined at a pinned engine/language version and identical ordered input bars. Persistence timestamps and new run IDs differ; source hashes, AST hashes, fills, metrics, and histories must match. Tests cover same-input repeats and snapshot reproduction.

## Normalized data and migration

Schema migration is additive and repeatable. Legacy daily cache rows with no provenance receive exact midnight-UTC timestamps, `timeframe = "1d"`, and explicit `legacy-daily-cache` migration provenance. A non-daily row is never mislabeled as migrated daily data; unattributed non-daily rows receive distinct normalization provenance. All new writers should supply exact timestamp, explicit timeframe, source, and retrieval/dataset provenance.

Daily queries request `1d`, so minute records cannot change daily charts or backtests. Future historical and live adapters must emit the same `MarketBar` contract. A minute ingestion adapter needs its own source provenance and retention rules, not an engine-specific bar shape.

## External engine seam

A future adapter accepts a run snapshot and ordered normalized bars and returns ordered orders/fills, position/cash/equity/drawdown histories, metrics, benchmark or benchmark inputs, assumptions, and structured failures. It must persist its engine ID/version and disclose semantic differences. Adapter processes should be isolated and dependency versions pinned.

See [the framework research brief](framework-research.md) for LEAN, NautilusTrader, Backtrader, and vectorbt. The local interpreter remains the conformance reference. Fixtures must test signal timing, warmup, sizing, fees, risk exits, final-position treatment, and stable ordering before another engine's output is presented as comparable.

## Compatibility and intentionally deferred work

The v1 `strategy_definitions` table, `POST /api/backtests`, report endpoints, and `npm run backtest` remain. The legacy SMA request is translated to the immutable seeded `sma-crossover` v1 source and follows the same v2 interpreter/engine path. Historical v1 run rows remain queryable.

Live brokers, real-money execution, shorts, leverage, options, news, model calls, MCP, live strategy execution, production exchange simulation, liquidity/partial fills, taxes, corporate actions, and arbitrary Python/JavaScript strategies are intentionally deferred. UI or API wording must not imply those capabilities.
