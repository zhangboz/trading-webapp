# Paper Trading + Backtesting Webapp

A local, single-user paper-trading app with historical playback, market and
pending orders, a server-authoritative portfolio, and no connection to a real
brokerage account.

## Quick start

Requires Node.js 18 or newer.

```powershell
Copy-Item .env.example .env
npm install
npm run dev
```

On macOS or Linux, use `cp .env.example .env` for the first command. One root
`npm install` installs the root, client, and server dependencies. Then open
<http://localhost:3000>. The API health endpoint is
<http://127.0.0.1:3002/api/health>.

The defaults work without API keys. Add keys to `.env` only when you want the
external market-data integrations:

- `TIINGO_API_KEY` is used for ticker search and historical data refreshes.
- `FINNHUB_API_KEY` is used for live quotes when available.

Never commit `.env`; it is ignored by Git.

## Demo market data

When `price_cache` is empty, the server seeds roughly three years of
deterministic weekday demo prices for AAPL, MSFT, NVDA, TSLA, and SPY. It never
adds the seed to a nonempty cache. Responses identify seeded records as demo
data, and the UI displays a demo-data badge. This makes a fresh checkout
testable offline; it is not a claim about current or historical market prices.

With an API key configured, normal search/refresh flows can add real market
data. The app falls back to cached data if an external service is unavailable.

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

## Commands

```text
npm run dev      Start the API and Vite development server
npm run server   Start only the API
npm run client   Start only Vite, bound to localhost
npm run build    Create the production client build
npm test         Run the complete server test suite
npm run strategy Validate, save, list, run, report, or reproduce DSL strategies
npm run backtest Run the legacy SMA-compatible backtest command
```

## Programmable Strategy Workbench

Open **Strategy workbench** in the application header. The durable **Strategies**
view provides seeded SMA crossover, RSI mean-reversion, and price-channel
examples; exact-source editing; compiler diagnostics; immutable saves; parameter
inputs; and run settings. **Backtest runs** keeps run history and dedicated result
URLs with source/hash context, fills, round trips, metrics, equity/drawdown,
assumptions, provenance, and JSON/Markdown reports.

Strategies use restricted Trading DSL v1. It is parsed to a canonical AST and
interpreted by fixed built-ins; it cannot execute JavaScript/Python, import code,
or access the network, filesystem, processes, environment, clock, or randomness.
Signals use completed bars and execute at the next bar open. Every run snapshots
the exact immutable source/version, language/engine versions, hashes, normalized
parameters, settings, data provenance, accounting histories, assumptions, and
complete fill ledger.

Use the shared service from a terminal (PowerShell examples):

```powershell
npm run strategy -- list
npm run strategy -- validate --source-file .\my-strategy.dsl
npm run strategy -- save --source-file .\my-strategy.dsl
npm run strategy -- run --strategy sma-crossover --version 1 --symbol AAPL --from 2025-01-01 --to 2025-12-31 --starting-cash 10000 --parameters '{"fastPeriod":10,"slowPeriod":30}'
npm run strategy -- report --run RUN_ID --format markdown
npm run strategy -- reproduce --run RUN_ID
```

Commands emit a compact structured result (or the requested report) and use the
same compiler, interpreter, persistence, normalized data, and engine path as the
API and browser. The default runtime database is `data/trading.db`. The legacy
`npm run backtest -- --strategy sma-crossover ...` command remains compatible.

With the API running, launch a saved strategy through HTTP:

```powershell
$body = @{
  symbol = 'AAPL'
  startDate = '2025-01-01'
  endDate = '2025-12-31'
  timeframe = '1d'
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
[the v2 architecture decision](docs/backtesting-architecture.md), and
[the external-framework research brief](docs/framework-research.md).

### Backtesting limitations

- The bundled feed contains deterministic daily demo bars, not actual market
  history. Minute bars fit the normalized schema but no minute-data ingestion
  adapter ships in v1.
- The reference engine uses whole shares, long-only positions, next-bar-open
  fills, configurable all-cash/percent sizing, basic risk exits, and simplified
  fee assumptions. It does not model liquidity, partial fills, latency, taxes,
  corporate actions, or production-grade slippage.
- Open positions are marked to the final close. Win rate is `null` until at
  least one round trip closes.
- `fillCount` counts executions; `completedRoundTrips` counts closed buy/sell
  pairs. The separate buy-and-hold benchmark enters at the first bar open,
  unlike a DSL strategy's next-bar entry, and reports label that distinction.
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
