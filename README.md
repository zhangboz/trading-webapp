# Paper Trading + Backtesting Webapp

A local, single-user paper-trading app with historical playback, market and
pending orders, a server-authoritative portfolio, and no connection to a real
brokerage account.

## Quick start with Docker

Requires Docker Desktop, or Docker Engine with Docker Compose v2. No Node.js,
Python, or npm installation is required on the host.

On Windows PowerShell, run:

```text
.\docker-start.cmd
```

From Windows Command Prompt, run `docker-start.cmd`.

On macOS or Linux, run:

```bash
bash ./docker-start.sh
```

The launcher checks that Docker is running, asks once for an optional Tiingo
API key, builds the frontend and API containers, and starts the app. Press
Enter at the key prompt to use offline deterministic demo data. Then open
<http://localhost:3000>.

The direct Compose equivalent is:

```text
docker compose up --build --detach
```

The API health endpoint is available through the same local origin at
<http://localhost:3000/api/health>. The API is not published on a separate
host port.

The default setup uses synthetic demo data and does not enable the Tiingo
scheduler. A configured Tiingo key is used only for explicitly requested
historical-data operations; it does not start background acquisition.

Never commit `.env`; it is ignored by Git.

## Docker lifecycle

```text
docker compose logs -f                Follow application logs
docker compose down                   Stop containers and keep local data
docker compose up --build --detach    Rebuild after pulling updates
docker compose down --volumes         Reset the local database and demo state
```

The SQLite database is stored in the named Docker volume
`trading-lab-data`, so rebuilding or stopping the containers does not remove
paper-trading state. `docker compose down --volumes` is intentionally
destructive and recreates a fresh demo database on the next start.

## Demo market data

When `price_cache` is empty, the server seeds roughly three years of
deterministic exchange-session demo prices for AAPL, MSFT, NVDA, TSLA, and SPY. It never
adds the seed to a nonempty cache. Responses identify seeded records as demo
data, and the UI displays a demo-data badge. This makes a fresh checkout
testable offline; it is not a claim about current or historical market prices.

The Datasets UI repeats a red **SYNTHETIC DEMO DATA** warning and every dataset,
snapshot, backtest, and experiment retains its source category. A configured
provider never changes a demo dataset into real data; it creates a separately
identified provider dataset.

## Tiingo Free-Tier Historical Data and Local Cache v6

Open **Strategy workbench → Datasets** to inspect or create historical inputs.
The catalog and research result pages distinguish four source classes:

- **Synthetic demo**: deterministic synthetic daily bars. These are never described as
  observed, raw, or adjusted real prices.
- **CSV import**: user-supplied daily or one-minute OHLCV with an explicit
  `raw` or `provider-adjusted` declaration. CSV describes the transport, not
  whether the upstream source is genuine or licensed. An optional versioned
  provenance manifest records and cross-checks source, terms, rights,
  adjustment policy, checksum, and row count.
- **Public external / real historical**: Tiingo end-of-day data acquired only
  through the durable cache and app-local budget controller. Raw and
  Tiingo-adjusted fields share one download, and the key is sent only in the
  outbound authorization header.
- **Legacy / unknown**: older backtests or experiments without positive dataset
  provenance. Missing metadata never defaults to a real-provider label.

The v5 source audit found no current source that simultaneously offers
anonymous no-key access, clear local-use/storage rights, documented US daily
OHLCV, and reliable adjustment semantics. No external bars were downloaded or
relabeled to force a success result. See the complete
[free market-data source audit](docs/free-market-data-source-audit.md), including
the ranked Tiingo, Alpha Vantage, and Nasdaq Data Link authorization options.

The user-authorized Tiingo Starter integration now has genuine provider-adjusted
daily datasets for SPY, QQQ, IWM, AAPL, MSFT, NVDA, AMZN, and GOOGL from
2010-01-04 through 2026-07-17. The bounded bootstrap used eight HTTP requests
and 8,520,144 response bytes. Automatic scheduling is off unless
`TIINGO_SCHEDULER_ENABLED=true` is explicitly set. Ticker search is local-only.
Contained requests, backtests, experiments, reports, and reproductions use the
durable cache or immutable snapshots and make zero Tiingo requests.

The cache modes, local 40/hour, 800/day, 400-symbol/month, and 750 MiB/month
guards, API/CLI commands, 429 behavior, and limitations are documented in
[Tiingo Free-Tier Historical Data and Local Cache v6](docs/tiingo-free-tier-cache-v6.md).
The exact sanitized acquisition and research evidence is in the
[v6 bootstrap report](docs/tiingo-bootstrap-v6-report.md).

Every ingestion is previewed through a versioned provider adapter, pinned
US-equity session calendar, and quality pipeline before persistence. Invalid
bars are rejected; valid previews become immutable dataset revisions and
content-addressed snapshots. Quality reports show expected/observed/missing
bars while keeping weekends and exchange holidays separate from actual gaps.

The built-in calendar covers regular US-equity core sessions in
`America/New_York`: 9:30 a.m.–4:00 p.m. ET, or 9:30 a.m.–1:00 p.m. on pinned
early closes. It handles weekends, standard holidays, known exceptional
closures, daylight-saving transitions, and 390/210 expected one-minute bars.
It is audited for 1990–2035; pre-market, after-hours, and unscheduled closures
not in the pinned table are outside its contract.

CSV examples, provider semantics, API contracts, quality rules, limits, and
snapshot behavior are documented in
[Market Data Foundation v4](docs/market-data-foundation-v4.md). The Tiingo
adapter follows Tiingo's [official EOD documentation](https://www.tiingo.com/documentation/end-of-day),
and the calendar is pinned against the [official NYSE hours and holiday calendar](https://www.nyse.com/trade/hours-calendars).

## What is authoritative

The backend owns the portfolio, orders, transactions, and Time Machine clock.
The browser renders that state and may cache chart data for performance. A
successful order response is the point at which the UI considers a trade
accepted.

Pending orders use these trigger rules:

| Order | Buy triggers when | Sell triggers when |
| --- | --- | --- |
| Limit | market price is at or below the limit | market price is at or above the limit |
| Stop | market price is at or above the stop | market price is at or below the stop |

Market orders require an available server-side price. Quantities must be
positive whole shares. Resetting the portfolio returns it to $10,000 and clears
its positions, orders, and transaction history.

## User commands

```text
.\docker-start.cmd                  Start or rebuild the local Docker app (Windows)
bash ./docker-start.sh              Start or rebuild the local Docker app (macOS/Linux)
docker compose logs -f              Follow application logs
docker compose down                 Stop containers and keep local data
docker compose down --volumes       Reset local database and demo state
```

The existing npm commands remain available for repository maintainers and
automation, but are not required for the Docker setup.

## Maintainer and automation commands

```text
npm run dev       Start the API and Vite development server
npm run server    Start only the API
npm run client    Start only Vite, bound to localhost
npm run build     Create the production client build
npm test          Run the complete server test suite
npm run strategy  Validate, save, list, run, report, or reproduce DSL strategies
npm run dataset   Inspect providers; preview/import/list/verify datasets and snapshots
npm run experiment Preview, launch, poll, page, report, compare, or reproduce experiments
npm run backtest  Run the legacy SMA-compatible backtest command
```

## Programmable Strategy Workbench

Open **Strategy workbench** in the application header. **Datasets** is the
required first stop for trusted research inputs. The durable **Strategies**
view provides seeded SMA crossover, RSI mean-reversion, and price-channel
examples; exact-source editing; compiler diagnostics; immutable saves; parameter
inputs; and run settings. **Backtest runs** keeps run history and dedicated result
URLs with source/hash context, fills, round trips, metrics, equity/drawdown,
assumptions, provenance, and JSON/Markdown reports.

Strategies use restricted Trading DSL v1. It is parsed to a canonical AST and
interpreted by fixed built-ins; it cannot execute JavaScript/Python, import code,
or access the network, filesystem, processes, environment, clock, or randomness.
Signals use completed bars and execute at the next bar open. Every new
saved-strategy run explicitly selects an immutable dataset snapshot and snapshots
the exact immutable source/version, language/engine versions, hashes, normalized
parameters, settings, data provenance, accounting histories, assumptions, and
complete fill ledger.

Use the shared service from a terminal (PowerShell examples):

```powershell
npm run strategy -- list
npm run strategy -- validate --source-file .\my-strategy.dsl
npm run strategy -- save --source-file .\my-strategy.dsl
npm run dataset -- list
npm run strategy -- run --strategy sma-crossover --version 1 --snapshot-id SNAPSHOT_ID --starting-cash 10000 --parameters '{"fastPeriod":10,"slowPeriod":30}'
npm run strategy -- report --run-id RUN_ID --format markdown
npm run strategy -- reproduce --run-id RUN_ID
```

Commands emit a compact structured result (or the requested report) and use the
same compiler, interpreter, persistence, normalized data, and engine path as the
API and browser. The default runtime database is `data/trading.db`. The legacy
command remains available for compatibility; pass `--snapshot-id` to route it
through the explicit saved-strategy snapshot path.

With the API running, launch a saved strategy through HTTP:

```powershell
$body = @{
  marketDataSnapshotId = 'SNAPSHOT_ID'
  startingCash = 10000
  parameters = @{ fastPeriod = 10; slowPeriod = 30 }
} | ConvertTo-Json -Depth 4

$run = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3002/api/strategies/sma-crossover/versions/1/backtests -ContentType application/json -Body $body
Invoke-RestMethod http://127.0.0.1:3002/api/backtests/$($run.data.run.id)
Invoke-RestMethod http://127.0.0.1:3002/api/backtests/$($run.data.run.id)/report
Invoke-RestMethod http://127.0.0.1:3002/api/backtests?limit=20
```

The report endpoint returns structured JSON plus human-readable Markdown. See
[the complete language and agent guide](docs/strategy-language-v1.md),
[the architecture decision](docs/backtesting-architecture.md),
[the experiment and worker guide](docs/experiments.md),
[the current project status](docs/project-status.md), and
[the external-framework research brief](docs/framework-research.md).

## Multi-asset portfolio rotation

Open **Strategy workbench > Portfolio rotation** to test a model or rule system
that emits dated target allocations. This is separate from the single-asset
Trading DSL. A target can reduce one ticker to zero, add another ticker, or
allocate any remaining weight to `CASH`.

Each ticker is snapshotted independently before a run. Decisions are evaluated
against completed bars shared by the full universe and fill at the next common
bar open. The engine sells before buying, uses whole shares, applies the selected
fee/slippage profile, and enforces configurable maximum positions, maximum
ticker weight, minimum cash, and optional turnover per rebalance. Saved reports
contain allocation history, per-symbol fills, cash/equity/drawdown, target-vs-
actual weight drift, an equal-weight benchmark, and exact reproduction hashes.

The browser includes an executable AAPL/NVDA/TSLA/MSFT/MU example. The same run
can be launched through the API:

```powershell
$body = @{
  name = 'Model sector rotation'
  symbols = @('AAPL', 'NVDA', 'TSLA', 'MSFT', 'MU')
  startDate = '2025-06-02'
  endDate = '2025-07-10'
  startingCash = 10000
  strategy = @{
    type = 'scheduled-target-weights'
    initialWeights = @{ AAPL = .25; NVDA = .25; TSLA = .25; MSFT = .25 }
    decisions = @(
      @{
        signalDate = '2025-06-20'
        reason = 'Reduce software exposure'
        targetWeights = @{ AAPL = .25; NVDA = .25; TSLA = .25; MU = .25 }
      },
      @{
        signalDate = '2025-06-30'
        reason = 'Hold dry powder'
        targetWeights = @{ AAPL = .25; TSLA = .25; CASH = .50 }
      }
    )
  }
  constraints = @{ maxPositions = 5; maxPositionWeight = .50; minCashWeight = 0 }
} | ConvertTo-Json -Depth 8

$run = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3002/api/portfolio-backtests -ContentType application/json -Body $body
Invoke-RestMethod http://127.0.0.1:3002/api/portfolio-backtests/$($run.data.run.id)/report
Invoke-RestMethod -Method Post http://127.0.0.1:3002/api/portfolio-backtests/$($run.data.run.id)/reproduce
```

No allocation strategy can guarantee a positive return. The adapter measures
historical results under stated assumptions; it does not call a model, place
live orders, model taxes, or eliminate selection/overfitting risk.

## Experiments

The **Experiments** tab runs bounded parameter sweeps or chronological
walk-forward studies against an explicitly selected immutable snapshot. A
single durable worker executes one experiment at a time, checkpoints progress
between child evaluations, supports cancellation, and requeues interrupted work
after restart. Completed results omit heavyweight child histories; status
polling is compact and child summaries are lazy, filtered, and paginated.

Warnings carry a scope such as selected result, aggregate out-of-sample,
locked test, fold, experiment protocol, or individual candidate. Losing
candidate warnings are not shown as unlabelled warnings on the winner.

See [Experiments and worker lifecycle](docs/experiments.md) for API/CLI commands,
metrics, persistence, reproduction, resource limits, and interpretation.

### Backtesting and data limitations

- The bundled feed is synthetic daily demo data. The CSV adapter accepts daily
  and one-minute bars, while the optional Tiingo adapter is daily-only; daily
  data is never relabelled or expanded into intraday bars.
- The reference engine uses whole shares, long-only positions, next-bar-open
  fills, configurable all-cash/percent sizing, basic risk exits, and simplified
  fee assumptions. It does not model liquidity, partial fills, latency, taxes,
  corporate actions, or production-grade slippage.
- Open positions are marked to the final close. Win rate is `null` until at
  least one round trip closes.
- `fillCount` counts executions; `completedRoundTrips` counts closed buy/sell
  pairs. The separate buy-and-hold benchmark enters at the first bar open,
  unlike a DSL strategy's next-bar entry, and reports label that distinction.
- The session calendar covers regular US-equity core hours, not pre-market,
  after-hours, auctions, halt calendars, or every possible unscheduled closure.
- Corporate-action adjustments are accepted only when explicitly supplied by
  a provider or declared by the CSV importer; the app never invents them.
- Live brokers, real-money execution, shorts, options, news, MCP, and model API
  calls are intentionally not implemented.

## Security defaults

Both services started through the root scripts bind to the local machine by
default. The API accepts browser requests from localhost/127.0.0.1/[::1] and
the exact additional origins in `CORS_ORIGINS`. The admin refresh endpoint
returns 404 when `ADMIN_TOKEN` is empty; when configured, it accepts either
`Authorization: Bearer <token>` or `X-Admin-Token: <token>`.

This is still a single-user development app: ordinary portfolio and order APIs
do not provide user accounts or authentication. Do not expose it directly to
the public internet.

To test from another trusted device on your LAN, explicitly set `HOST=0.0.0.0`,
add the frontend's LAN URL to `CORS_ORIGINS`, and start Vite with a LAN bind in a
second terminal:

```powershell
npm run server
npm --prefix client run dev -- --host 0.0.0.0
```

Use a firewall, a strong `ADMIN_TOKEN`, and a trusted network. Setting
`HOST=0.0.0.0` is an opt-in to network access, not an authentication layer.

## Data and configuration

- Runtime database: `data/trading.db` (created automatically, ignored by Git)
- Environment file: root `.env`, copied from `.env.example`
- Frontend: `client/`
- API: `server/`
- Historical bulk-download helper: `scripts/bulk_download.py`

The bulk-download helper is optional and has separate Python dependencies; it
is not needed for the seeded demo experience.
