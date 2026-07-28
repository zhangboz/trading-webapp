# Project status

## What the app can do now

This is a local research and paper-trading application. It can track a virtual
portfolio, place simulated market/limit/stop orders, replay historical dates,
write strategies in a small safe trading language, save immutable strategy
versions, run deterministic backtests, and reproduce earlier results.

The Strategy Workbench now has five connected areas:

- **Datasets** previews and validates synthetic demo, user-imported CSV, or
  Tiingo end-of-day history through a guarded durable cache; stores immutable
  revisions/snapshots; and shows provenance, adjustment status, quality gaps,
  cache coverage, quota usage, and hashes.
- **Strategies** compiles restricted Trading DSL v1 and runs a saved version
  only after the user selects a concrete immutable dataset snapshot.
- **Backtest runs** shows metrics, fills, assumptions, the exact strategy source,
  dataset/snapshot identity, and deterministic reproduction.
- **Experiments** runs bounded parameter sweeps or chronological walk-forward
  studies with compact progress, paged child evidence, cancellation, scoped
  warnings, reports, comparison, and exact reproduction.
- **Portfolio rotation** consumes dated model/rule target weights across
  multiple immutable ticker snapshots, supports explicit cash allocations and
  portfolio constraints, executes deterministic next-common-open rebalances,
  and saves allocation/fill/equity histories for exact reproduction.

The browser, HTTP API, and CLI are thin interfaces over the same services and
versioned JSON contracts.

## What data it uses

A fresh database contains deterministic **synthetic demo data** for several US
symbols so the app works offline. It is useful for exercising workflows but is
not actual market history. Red labels identify it throughout the workbench.

Users can import deterministic daily or one-minute OHLCV CSV. CSV timestamps,
session coverage, duplicates, conflicts, price relationships, and gaps are
validated before persistence. The user must say whether the source is raw or
provider-adjusted; the app never invents corporate-action adjustments. A
versioned provenance manifest can record the original source and terms URL,
retrieval time, rights, exchange, adjustment policy, SHA-256, row count, and
warnings. The server cross-checks the manifest but keeps the transport labeled
**CSV IMPORT** rather than treating user-supplied assertions as provider proof.

The v5 no-key source audit examined Nasdaq Data Link WIKI, Stooq, official NYSE
products, SEC data, CRSP/WRDS, a licensed static Plotly sample, and unofficial
Yahoo/yfinance routes. No candidate passed every anonymous-access, legal, and
technical gate, so no external bars were acquired. Details and the ranked
free-key handoff are in [the source audit](free-market-data-source-audit.md).

Tiingo is the active real-data provider. Eight provider-adjusted datasets now
cover SPY, QQQ, IWM, AAPL, MSFT, NVDA, AMZN, and GOOGL from 2010-01-04 through
2026-07-17. The bootstrap used eight upstream calls and 8,520,144 bytes. The
durable ignored cache retains raw and adjusted fields, split factors, cash
dividends, hashes, interval coverage, and sanitized request evidence.

Automatic Tiingo scheduling is off by default and requires
`TIINGO_SCHEDULER_ENABLED=true`. Cache-first requests fetch only uncovered
intervals; cache-only never contacts the provider; refresh-tail and
force-revalidate are explicit. Backtests and experiments consume immutable
snapshots only. The test suite mocks all Tiingo network access.

## What remains simulated or intentionally limited

- Orders, fills, fees, slippage, and portfolio accounting are research
  simulations; no order reaches a broker.
- Both reference engines are long-only, whole-share, and next-bar-open. The
  portfolio adapter aligns exact common timestamps and sells before buying. They
  do not model liquidity, partial fills, latency, taxes, or a full exchange
  order book.
- The built-in demo feed is synthetic. Tiingo is daily-only in this milestone;
  minute-ready data comes from CSV.
- The US-equity calendar covers regular core sessions and pinned known
  holidays/early closes, not live halt notices, pre-market, or after-hours.
- Quality checks identify suspicious evidence but cannot prove that an upstream
  provider handled every corporate action correctly.
- Experiment evidence does not remove selection bias or make a future-return
  claim. This app is not investment advice.
- Portfolio rotation can reduce concentration or hold cash, but cannot
  guarantee positive returns. The adapter tests supplied decisions; it does not
  make predictions or call an external model.

## Recommended next milestones

1. Add a maintained exchange-calendar dependency or automated official-calendar
   update/audit pipeline with versioned exceptional closures.
2. Add stronger research governance: sealed test-set access, multiple-testing
   corrections, experiment annotations, and exportable audit bundles.
