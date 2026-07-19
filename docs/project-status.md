# Project status

## What the app can do now

This is a local research and paper-trading application. It can track a virtual
portfolio, place simulated market/limit/stop orders, replay historical dates,
write strategies in a small safe trading language, save immutable strategy
versions, run deterministic backtests, and reproduce earlier results.

The Strategy Workbench now has four connected areas:

- **Datasets** previews and validates synthetic demo, user-imported CSV, or
  optional Tiingo end-of-day history; stores immutable revisions/snapshots; and
  shows provenance, adjustment status, quality gaps, and hashes.
- **Strategies** compiles restricted Trading DSL v1 and runs a saved version
  only after the user selects a concrete immutable dataset snapshot.
- **Backtest runs** shows metrics, fills, assumptions, the exact strategy source,
  dataset/snapshot identity, and deterministic reproduction.
- **Experiments** runs bounded parameter sweeps or chronological walk-forward
  studies with compact progress, paged child evidence, cancellation, scoped
  warnings, reports, comparison, and exact reproduction.

The browser, HTTP API, and CLI are thin interfaces over the same services and
versioned JSON contracts.

## What data it uses

A fresh database contains deterministic **synthetic demo data** for several US
symbols so the app works offline. It is useful for exercising workflows but is
not actual market history. Red labels identify it throughout the workbench.

Users can import deterministic daily or one-minute OHLCV CSV. CSV timestamps,
session coverage, duplicates, conflicts, price relationships, and gaps are
validated before persistence. The user must say whether the source is raw or
provider-adjusted; the app never invents corporate-action adjustments.

Tiingo is the first optional real-data provider. It uses Tiingo's official
end-of-day endpoint only and requires `TIINGO_API_KEY`. The key is not stored or
returned. The adapter is fully tested with mocked official response shapes, so
the app does not require a real credential to run its test suite.

## What remains simulated or intentionally limited

- Orders, fills, fees, slippage, and portfolio accounting are research
  simulations; no order reaches a broker.
- The strategy engine is long-only, whole-share, and next-bar-open. It does not
  model liquidity, partial fills, latency, taxes, or a full exchange order book.
- The built-in demo feed is synthetic. Tiingo is daily-only in this milestone;
  minute-ready data comes from CSV.
- The US-equity calendar covers regular core sessions and pinned known
  holidays/early closes, not live halt notices, pre-market, or after-hours.
- Quality checks identify suspicious evidence but cannot prove that an upstream
  provider handled every corporate action correctly.
- Experiment evidence does not remove selection bias or make a future-return
  claim. This app is not investment advice.

## Recommended next milestones

1. Add a maintained exchange-calendar dependency or automated official-calendar
   update/audit pipeline with versioned exceptional closures.
2. Add a second licensed minute-data provider and corporate-action reference
   feed, then compare independent source identities and adjustment histories.
3. Add stronger research governance: sealed test-set access, multiple-testing
   corrections, experiment annotations, and exportable audit bundles.
