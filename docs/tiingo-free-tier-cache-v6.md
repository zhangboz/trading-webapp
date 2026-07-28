# Tiingo Free-Tier Historical Data and Local Cache v6

## Purpose

Tiingo is treated as a scarce acquisition source, not as a runtime dependency.
One successful response is stored in a durable local cache with both raw and
provider-adjusted fields. Dataset revisions and content-addressed snapshots are
then derived locally. Backtests, reports, reproductions, and experiments accept
snapshot IDs and never invoke the Tiingo provider.

The API key exists only in the ignored root `.env`. It is sent in the outbound
`Authorization: Token ...` header and is never placed in a URL, database row,
API response, report, snapshot, log, test snapshot, or tracked example file.
`.env.example` contains the blank `TIINGO_API_KEY=` placeholder.

## Safe startup and scheduling

Automatic Tiingo scheduling is off by default. Setting `TIINGO_API_KEY` alone
does not schedule a request. Background refresh requires the separate explicit
setting:

```dotenv
TIINGO_SCHEDULER_ENABLED=true
```

When enabled, the scheduler uses `refresh-tail` through the same cache, request
ledger, one-request concurrency gate, rate-limit hold, and local budgets as
manual acquisition. Ticker search is deliberately local-only and never spends
Tiingo quota.

## Durable cache contract

`tiingo_cache_bars` stores one current row per symbol and session date:

- raw and adjusted open/high/low/close/volume;
- split factor and cash dividend;
- retrieval time and adapter version;
- response, acquisition, and per-row content hashes.

`tiingo_cache_acquisitions` stores every successfully requested interval,
including a successful empty response. It records response bytes, response
hash, row count, sanitized HTTP metadata, and added/changed/unchanged/removed
comparison counts. Interval records prevent repeated downloads of suspended,
missing, weekend, or holiday coverage.

`tiingo_request_ledger` contains only sanitized acquisition evidence: request
time, symbol, range, cache mode/status, upstream request count, HTTP/rate-limit
status, response bytes/hash, retry decision, hold-until time, and whether the
symbol was new to the app's monthly ledger. Authorization headers are never
stored.

The database is ignored runtime state. Restarting the server preserves all
three tables. Simultaneous identical acquisitions share one promise, while a
serialized queue limits all distinct Tiingo HTTP work to one concurrent call.

## Cache modes

| Mode | Network behavior |
| --- | --- |
| `cache-only` | Never contacts Tiingo. Returns only durable cached rows. |
| `cache-first` | Default. Requests only genuinely uncovered intervals. Fully contained ranges use zero calls. |
| `refresh-tail` | Explicitly re-fetches the newest completed US trading sessions. |
| `force-revalidate` | Explicitly re-fetches the effective requested range. |

All modes clamp the end date to the last completed regular US trading session.
The current incomplete trading day is not accepted as a completed daily bar.
Raw and provider-adjusted datasets reuse the same cached response; changing the
view does not require another request.

Explicit refresh updates the provider cache, not an existing research
snapshot. If selected price content changes, persistence creates a new dataset
revision and snapshot. Earlier snapshots remain byte-for-byte reproducible and
can be compared with the new revision.

## App-local free-tier budget

The guarded request path applies conservative limits:

- 40 requests per rolling hour;
- 800 requests per UTC day;
- 400 unique symbols per UTC month;
- 750 MiB of response data per UTC month;
- one concurrent Tiingo request.

These meters cover only this application. They cannot observe requests made by
another program or device using the same account.

HTTP 429 creates a persistent hold using `Retry-After` when available (one hour
otherwise), records a `not-retried` decision, stops the current acquisition,
and preserves every previously cached row. There is no automatic retry loop.

## HTTP workflows

- `GET /api/tiingo/status`
- `GET /api/tiingo/budget/status`
- `GET /api/tiingo/cache/symbols`
- `POST /api/tiingo/estimate`
- `POST /api/tiingo/sync`
- `POST /api/tiingo/ingest/cache-first`
- `POST /api/tiingo/refresh-tail`
- `POST /api/tiingo/force-revalidate`
- `POST /api/tiingo/cache/verify`
- `GET /api/tiingo/acquisition-report`

The estimate endpoint is dry-run only. It reports network intervals, expected
calls/new symbols, current app-local usage, and budget blockers without
contacting Tiingo.

## Agent CLI workflows

```powershell
npm run dataset -- tiingo-cache-status
npm run dataset -- tiingo-budget-status
npm run dataset -- tiingo-cache-list
npm run dataset -- tiingo-estimate --symbol SPY --from 2010-01-01 --to 2026-07-17 --mode cache-first
npm run dataset -- tiingo-ingest --symbol SPY --from 2010-01-01 --to 2026-07-17 --adjustment-status provider-adjusted
npm run dataset -- tiingo-cache-only --symbol SPY --from 2010-01-01 --to 2026-07-17 --adjustment-status raw
npm run dataset -- tiingo-refresh-tail --symbol SPY --from 2010-01-01 --to 2026-07-17 --adjustment-status provider-adjusted
npm run dataset -- tiingo-force-revalidate --symbol SPY --from 2010-01-01 --to 2026-07-17 --adjustment-status provider-adjusted
npm run dataset -- tiingo-cache-verify --symbol SPY --dataset-id <dataset-id> --snapshot-id <snapshot-id>
npm run dataset -- tiingo-report
```

`tiingo-report` and `/api/tiingo/acquisition-report` export the same sanitized
cache, ledger, and comparison evidence. They declare that they contain no
credentials.

## Research and data limitations

- Tiingo's adjusted fields are provider-supplied. The app does not independently
  recompute split or dividend adjustments.
- Upstream corrections may revise historical adjusted or raw values. Immutable
  local snapshots preserve what was used; they do not claim an upstream value
  can never change.
- A ticker list has survivorship and selection bias and does not include a
  point-in-time security master, delisted universe, or historical constituents.
- The pinned calendar covers regular US core sessions and known exceptional
  closures. It does not model intraday halts, pre-market, or after-hours data.
- Historical profitability is not evidence of future profit.

See [the sanitized v6 bootstrap report](tiingo-bootstrap-v6-report.md) for the
bounded live acquisition and snapshot-only research demonstration.
