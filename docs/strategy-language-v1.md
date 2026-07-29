# Trading DSL v1 guide

Trading DSL v1 is the restricted, declarative language executed by the Programmable Strategy Workbench. It is intentionally not JavaScript, Python, or a template that expands into either language. Source is parsed into a canonical AST and interpreted by a fixed evaluator. Strategy source cannot import modules, call the network, read files, start processes, inspect environment variables, access a clock, generate randomness, or execute arbitrary code.

## Complete program shape

Blank lines and comments beginning with `#` are ignored. A program must contain one strategy header, `name`, `description`, `market`, `entry`, `exit`, `size`, and `warmup`. `summary`, parameters, indicators, and risk rules are optional. Declarations are line-oriented; their recommended order is:

```text
strategy example-id version 1
name "Human-readable name"
description "What the strategy does"
summary "Pseudocode an analyst can audit"
market open, high, low, close, volume, bar_index, in_position
param lookback integer default 20 min 2 max 250
indicator average = sma(close, lookback)
entry = close > average and not in_position
exit = close < average
size = percent_equity(0.75)
risk stop_loss_pct = 0.08
warmup = lookback
```

Identifiers use letters, digits, and underscores and may not start with a digit. Strategy IDs use lowercase letters, digits, and hyphens, begin with a lowercase letter, and are at most 64 characters. Versions are positive integers. Metadata values are JSON-style double-quoted strings.

## Declarations

| Declaration | Contract |
| --- | --- |
| `strategy ID version N` | Immutable strategy identity and positive version. Saving different source over an existing ID/version is rejected. |
| `name "..."` | Required display name. |
| `description "..."` | Required durable explanation. |
| `summary "..."` | Optional human-readable pseudocode. |
| `market field, ...` | Declares the market values the program may reference. |
| `param name TYPE default V [min V] [max V]` | Declares an `integer`, `number`, or `boolean` input. Numeric windows must use a bounded integer parameter. |
| `indicator name = EXPR` | Declares a derived series. Indicators may refer only to earlier declarations, so order is significant. |
| `entry = BOOLEAN` | Target-state entry signal evaluated after each completed bar. |
| `exit = BOOLEAN` | Target-state exit signal evaluated after each completed bar. |
| `size = all_cash` | Invest all available cash in whole shares. |
| `size = percent_equity(FRACTION)` | Invest a fraction in `(0, 1]` in whole shares. |
| `risk stop_loss_pct = FRACTION` | Exit when the completed close is at or below entry price times `1 - FRACTION`; runtime range `(0, 1]`. |
| `risk take_profit_pct = FRACTION` | Exit when the completed close is at or above entry price times `1 + FRACTION`; runtime range `(0, 10]`. |
| `risk max_holding_bars = N` | Exit at the configured completed-bar holding age; integer range 1 through 500. |
| `warmup = N` | Minimum completed bars before signals. Must be an integer literal or integer parameter from 0 through 500. The interpreter also enforces the greater derived lookback. |

Market fields are `open`, `high`, `low`, `close`, `volume`, `bar_index`, and `in_position`. `bar_index` begins at zero. `in_position` is the position state supplied for the completed bar.

Parameters are validated against their saved schema before execution. Unknown overrides, non-finite numbers, incorrect types, fractional integers, and out-of-range values fail the run; values are never silently clamped.

## Expressions

Numeric literals support decimals and scientific notation. Boolean literals are `true` and `false`. Parentheses and these operators are supported, from lower to higher precedence:

1. `or`
2. `and`
3. `==`, `!=`, `>`, `>=`, `<`, `<=`
4. `+`, `-`
5. `*`, `/`
6. unary `not`, unary `+`, unary `-`

Arithmetic on unavailable values remains unavailable. Division by zero produces an unavailable value, not infinity. A comparison against an unavailable numeric value is false. Entry and exit must compile to booleans; sizing must compile to a sizing value.

## Built-ins

All functions operate on completed series values. A `window` argument is either an integer literal or an integer parameter bounded from 1 through 500.

| Function | Result |
| --- | --- |
| `sma(series, window)` | Arithmetic mean over the window. |
| `ema(series, window)` | EMA seeded by an SMA, then updated with `2 / (window + 1)`. |
| `rsi(series, window)` | Windowed RSI from average gains and losses; flat windows return 50. |
| `atr(window)` | Mean true range from declared OHLC inputs. |
| `roc(series, window)` | Fractional rate of change, `current / prior - 1`. |
| `pct_return(series, window)` | Alias of fractional rate of change. |
| `rolling_min(series, window)` | Minimum over the window. |
| `rolling_max(series, window)` | Maximum over the window. |
| `rolling_mean(series, window)` | Arithmetic mean over the window. |
| `rolling_std(series, window)` | Population standard deviation over the window. |
| `lag(series, offset)` | Series value `offset` completed bars ago. |
| `ref(series, offset)` | Alias of `lag`. |
| `cross_above(left, right)` | True only when left is now above right and was previously at or below it. |
| `cross_below(left, right)` | True only when left is now below right and was previously at or above it. |
| `percent_equity(fraction)` | Position-sizing value; the fraction must resolve within `(0, 1]`. |
| `abs(number)` | Absolute value. |

`lag` and `ref` require a nonnegative integer literal no greater than 500. Negative offsets are rejected with `DSL_FUTURE_BAR_ACCESS`; dynamic offsets are not accepted. There is no future-bar function.

## Deterministic execution semantics

The engine evaluates the canonical AST after a bar closes. An entry or exit becomes a pending order that can fill only at the next bar's open. Fees are applied by the reference engine and quantities are positive whole shares. The engine is long-only and maintains at most one position. A final open position is marked to the final close; it is not force-sold.

Warmup is the larger of the declared warmup and the derived indicator lookback. Risk rules are checked using completed closes. If a strategy signal and a risk exit coincide, the risk reason is retained in the order audit record. The separate buy-and-hold benchmark enters at the first bar open; this deliberately differs from a DSL strategy's next-bar execution and is labeled in every report.

The same exact source, saved version, parameter values, ordered normalized market bars, starting cash, fee settings, language version, and engine version produce the same AST hashes, fills, metrics, and histories. A run snapshots all of these inputs. Reproduction runs from that source snapshot and records the originating run ID.

## Compile and runtime limits

| Resource | Limit |
| --- | ---: |
| Source characters | 16,384 |
| Source lines | 256 |
| Expression AST nodes | 500 |
| Expression AST depth | 32 |
| Parameters | 24 |
| Indicators | 32 |
| Window or lag | 500 bars |
| Evaluator work | 20,000 node evaluations per bar |

Compilation returns stable diagnostics with `code`, `severity`, `line`, `column`, `message`, and an optional `hint`. Syntax and type errors, unknown symbols/functions, unsafe general-code statements, unbounded windows, future access, and resource-limit violations do not produce an executable AST. Runtime has separate stable errors for invalid parameter values, work exhaustion, invalid windows, invalid sizing, and invalid risk values.

## Examples

The application seeds four immutable examples:

- `sma-crossover`: fast/slow SMA target-state crossover with all-cash sizing.
- `rsi-mean-reversion`: RSI threshold entry/exit, percent sizing, and a stop loss.
- `price-channel-breakout`: prior-bar rolling high/low breakout with a maximum holding period.
- `buy-and-hold`: a minimal next-bar-entry DSL strategy used to make the benchmark timing distinction explicit.

They are available in the Strategies UI and through `npm run strategy -- list`. Load one as the starting point for a new immutable version.

## CLI workflow

PowerShell examples:

```powershell
npm run strategy -- validate --source-file .\my-strategy.dsl
npm run strategy -- save --source-file .\my-strategy.dsl
npm run strategy -- list
npm run strategy -- show --strategy my-strategy --version 1
npm run dataset -- list
npm run strategy -- run --strategy my-strategy --version 1 --snapshot-id SNAPSHOT_ID --starting-cash 10000 --parameters '{"lookback":20}'
npm run strategy -- report --run-id RUN_ID --format markdown
npm run strategy -- report --run-id RUN_ID --format json
npm run strategy -- reproduce --run-id RUN_ID
```

Commands emit one structured JSON object on success except Markdown report output. They use the same compiler, persistence service, normalized market-data path, interpreter, and report generation as HTTP and the browser.

## HTTP workflow

| Method and path | Purpose |
| --- | --- |
| `POST /api/strategies/validate` | Compile `{ source }` without saving. |
| `POST /api/strategies` | Validate and immutably save `{ source }`. |
| `GET /api/strategies` | List strategies and their saved versions. |
| `GET /api/strategies/:id` | Get one strategy and its version history. |
| `GET /api/strategies/:id/versions/:version` | Get exact source, AST/hash metadata, schema, and status. |
| `POST /api/strategies/:id/versions/:version/backtests` | Run a saved version with required `marketDataSnapshotId`, starting cash, and parameters. |
| `GET /api/backtests` | List durable run history. |
| `GET /api/backtests/:id` | Get a dedicated durable result. |
| `GET /api/backtests/:id/report` | Get the structured JSON/Markdown report. |
| `POST /api/backtests/:id/reproduce` | Re-run the exact persisted strategy snapshot and settings. |

The legacy `POST /api/backtests` and `npm run backtest` interfaces remain available and are internally mapped to the saved v1 example.

## Guidance for coding agents

When creating a strategy, an agent should:

1. Start from a seeded example and state the intended rule in plain language.
2. Use only documented declarations, symbols, operators, and built-ins.
3. Use `lag(..., 1)` when a channel or threshold must exclude the current bar.
4. Bound every window parameter, declare a defensible warmup, and keep sizing within `(0, 1]`.
5. Validate and inspect every diagnostic before saving.
6. Save a new version rather than overwriting source. Verify the exact source hash and AST hash shown by the save response.
7. Select a persisted immutable dataset snapshot, run the saved ID/version with its snapshot ID, record the exact parameter set/data hash, and inspect fills as well as completed round trips.
8. Reproduce the run before treating a result as stable.

Do not ask the app to execute Python/JavaScript, add imports, call external data from strategy source, use negative lags, or edit a historical version. Do not describe fill count as trade count: a round trip normally contains a buy fill and a sell fill.

## Backtest interpretation checklist

- Confirm the source hash, AST hash, language version, engine version, parameters, dataset ID, snapshot ID/hash, date range, timeframe, adjustment status, and provenance.
- Confirm warmup leaves enough eligible bars and that no signal uses the current bar in a supposedly prior-only threshold.
- Compare strategy return with the separately labeled buy-and-hold benchmark, accounting for their different entry timing.
- Review every fill, fee, pending signal timestamp, and execution timestamp.
- Review drawdown, ending equity, exposure, completed round trips, win rate, and any final open position.
- Re-run with nearby parameters and out-of-sample dates; a single best-looking sample is not evidence of robustness.
- Treat demo data, daily bars, next-open fills, no slippage, no liquidity constraints, and omitted corporate actions/taxes as material limitations.

Backtests are research simulations, not investment advice. Selection bias, lookahead leakage in the research process, parameter overfitting, survivorship bias, data errors, benchmark mismatch, and unrealistic fill assumptions can all create impressive but non-repeatable results. The app prevents programmatic future-bar access; it cannot prevent a researcher from choosing a strategy after seeing the full sample.
