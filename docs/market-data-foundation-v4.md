# Market Data Foundation v4

This document is the operator and agent contract for historical market data.
The goal is not to maximize the number of feeds; it is to make every bar used
by research identifiable, quality-checked, immutable, and reproducible.

## Contract and provider boundary

Every adapter implements `MarketDataProvider` contract version 1 with two
operations:

- `capability()` describes the provider ID, adapter version, source kind,
  configuration state, supported timeframes, adjustment statuses, transport,
  and provider semantics.
- `ingest(normalizedRequest, rawInput)` returns `MarketDataIngestion` version 1
  with normalized bars, retrieval time, requested/available ranges, provider
  identity, payload hash, dataset identity, session assumptions, adjustment
  declaration, metadata, and parse issues.

The registry rejects unknown providers, unsupported timeframes, ambiguous
adjustment status, invalid symbols/ranges, unconfigured credentialed providers,
and responses with the wrong contract version. One ingestion is capped at
250,000 bars.

Every adapter emits the existing normalized shape:

```json
{
  "contract": "MarketBar",
  "version": 1,
  "symbol": "AAPL",
  "timestamp": "2025-03-10T13:30:00.000Z",
  "timeframe": "1m",
  "open": 100,
  "high": 101,
  "low": 99,
  "close": 100.5,
  "volume": 1000,
  "source": "CSV",
  "provenance": {}
}
```

Identity is `(symbol, timeframe, timestamp, source)`. Timestamps are canonical
ISO-8601 instants. `1d` and `1m` are different contracts; a daily bar is never
expanded, copied, or presented as minute data.

## Built-in adapters

| Provider ID | Badge | Timeframes | Adjustment status | Credential |
| --- | --- | --- | --- | --- |
| `deterministic-demo` | Demo | `1d` | `demo` | none |
| `csv-import` | CSV import | `1d`, `1m` | `raw`, `provider-adjusted` | none |
| `tiingo-eod` | Real provider | `1d` | `raw`, `provider-adjusted` | `TIINGO_API_KEY` |

Demo data is deterministic synthetic output, not observed history. It is
deliberately labeled `demo` rather than raw or adjusted.

The Tiingo adapter reaches the official `/tiingo/daily/<ticker>/prices`
endpoint only through the v6 durable cache and budget controller. In raw mode it maps `open`, `high`,
`low`, `close`, and `volume`. In provider-adjusted mode it maps `adjOpen`,
`adjHigh`, `adjLow`, `adjClose`, and `adjVolume`. Tiingo documents both raw and
adjusted EOD fields and describes its adjustment treatment; this app does not
recalculate or second-guess those values. See the
[official Tiingo EOD documentation](https://www.tiingo.com/documentation/end-of-day)
and [Tiingo authentication/usage documentation](https://www.tiingo.com/documentation/general).

`TIINGO_API_KEY` is read from the ignored root environment file and placed only
in the authorization header. It is never included in ingestion metadata,
provider capabilities, logs, API responses, datasets, revisions, snapshots, or
reports. Cached ranges remain usable without the key or network. Automatic
scheduling is off unless `TIINGO_SCHEDULER_ENABLED=true` is explicitly set.
See [Tiingo Free-Tier Historical Data and Local Cache v6](tiingo-free-tier-cache-v6.md)
for cache modes, request-ledger fields, local quotas, API/CLI workflows, and the
bounded live acquisition report.

## Deterministic CSV formats

CSV input is limited to 5 MiB. Parsing supports quoted fields and escaped
quotes. Rows remain in submitted order so non-monotonic data is diagnosed
instead of silently sorted. Required columns are `open`, `high`, `low`,
`close`, and `volume`; `symbol` is optional when every row is for the requested
symbol.

Daily CSV uses a `date` column in `YYYY-MM-DD` form (or a `timestamp` column).
The canonical timestamp is a midnight-UTC session-date anchor. It is not an
intraday execution time.

```csv
date,symbol,open,high,low,close,volume
2025-01-06,AAPL,100,102,99,101,1000000
2025-01-07,AAPL,101,103,100,102,1100000
```

Minute CSV requires `timestamp` with `Z` or an explicit UTC offset. Equivalent
instants are canonicalized to UTC; timestamps without an offset are rejected.

```csv
timestamp,symbol,open,high,low,close,volume
2025-03-10T09:30:00-04:00,AAPL,100,100.2,99.9,100.1,1200
2025-03-10T09:31:00-04:00,AAPL,100.1,100.3,100,100.2,900
```

The user must declare `raw` or `provider-adjusted`. This declaration records
provenance; it does not transform prices. A provider-adjusted CSV is trustworthy
only to the extent that its external creator is trustworthy.

CSV requests may also include `provenanceManifest`, a
`MarketDataProvenanceManifest` version 1 object. The adapter cross-checks the
manifest symbol, timeframe, timezone, adjustment policy, exact CSV SHA-256, and
data-row count. It also requires explicit declarations that the submitter's
terms permit local research and storage, and preserves the source/terms URLs,
source retrieval timestamp, optional exchange, redistribution policy, warnings,
and license notes. A valid manifest improves auditability but does not change
the source badge from **CSV IMPORT**.

The API supplies the manifest directly in `POST /api/datasets/preview`; the CLI
uses `--provenance-manifest <path-to-json>`. The UI accepts a separate JSON file
and shows the verified manifest hash before persistence. See
[the v5 source audit](free-market-data-source-audit.md) for the schema template
and authorization guidance.

## US-equity session calendar

`us-equities-core` version 1 uses `America/New_York` wall-clock time and emits
UTC instants after applying the correct daylight-saving offset for each date.
It models:

- weekends and standard US-equity holidays;
- Good Friday and Juneteenth from its exchange adoption;
- pinned exceptional full-day closures such as September 11, Hurricane Sandy,
  and national days of mourning;
- regular 9:30 a.m.–4:00 p.m. ET sessions (390 one-minute bars);
- pinned and rule-based 9:30 a.m.–1:00 p.m. ET early closes (210 one-minute
  bars).

NYSE publishes the same 9:30 a.m.–4:00 p.m. core session and 1:00 p.m. early
closes in its [official hours and holidays calendar](https://www.nyse.com/trade/hours-calendars).
Published early closes are pinned for 2024–2028; other years use documented
recurring rules. The adapter is audited for 1990–2035. Outside that range the
quality report adds `CALENDAR_RANGE_NOT_AUDITED`.

The calendar covers regular core trading only. It does not model pre-market,
after-hours, auctions, exchange-specific options hours, intraday halts, or an
unlisted future emergency closure.

## Quality pipeline

`MarketDataQualityReport` version 1 validates the exact submitted order and
produces structured issues with `severity`, `code`, `message`, and `evidence`.
It checks:

- finite OHLCV values, strictly positive prices, nonnegative volume, and
  `low <= open/close <= high`;
- normalized contract/version, symbol, timeframe, source, and provenance
  consistency;
- strictly increasing timestamps;
- duplicate identities and conflicting bars at the same identity;
- daily session-date anchors and one-minute core-session alignment;
- expected versus observed timestamps, missing bars, unexpected timestamps,
  incomplete minute sessions, and exchange-closed periods;
- suspicious close-to-close absolute returns of 25% or more.

Errors make `valid: false` and the preview has no persistence ID. Invalid data
is neither reordered nor normalized into apparently valid rows. Warnings allow
persistence with visible evidence. Missing expected bars remain missing; the
pipeline never fabricates replacements. Weekends, holidays, exceptional
closures, and early closes are listed separately from data gaps.

Evidence arrays are capped at 50 samples so diagnostics stay bounded while
counts retain the full result.

## Persistence and immutable snapshots

The schema migration is additive and repeatable. Existing cache rows, strategy
versions, runs, snapshots, and experiments remain readable.

- `market_data_ingestion_previews` temporarily stores only valid compressed
  previews. Invalid previews are returned but not persisted.
- `market_datasets` is a mutable catalog pointer to the current immutable
  revision and snapshot.
- `market_dataset_revisions` stores append-only provider identity, ranges,
  quality report, snapshot ID/hash, and retrieval metadata.
- `market_dataset_bars` stores the normalized bars for each revision.
- `market_data_snapshots` stores content-addressed, compressed canonical bars.

A refresh creates a new revision and never deletes prior bars or snapshot
records. Re-importing the same provider dataset identity is idempotent. Snapshot
verification compares a stored revision snapshot with the dataset's current
revision and reports added, missing, changed, and unchanged bars. Reproducing a
backtest or experiment reads the original stored snapshot, not the mutable
current dataset.

## HTTP API

All responses use versioned JSON envelopes and structured errors.

| Method and path | Purpose |
| --- | --- |
| `GET /api/market-data/providers` | Versioned provider/calendar capabilities and configuration state. |
| `POST /api/datasets/preview` | Ingest and validate without persisting a dataset. |
| `POST /api/datasets/import` | Persist a valid `previewId`. |
| `GET /api/datasets` | List compact dataset status; filters support symbol, timeframe, and provider kind. |
| `GET /api/datasets/:id?revisions=full` | Dataset details and optional immutable revision history. |
| `GET /api/datasets/:id/quality` | Current or selected revision quality report. |
| `POST /api/datasets/:id/refresh/preview` | Validate a source/provider refresh. |
| `POST /api/datasets/:id/refresh` | Append a validated refresh as a revision. |
| `GET /api/datasets/:id/snapshots` | List revision snapshot IDs and hashes. |
| `POST /api/datasets/:id/snapshots` | Content-address the current revision. |
| `POST /api/datasets/:id/snapshots/:snapshotId/verify` | Compare a stored snapshot with the current revision. |
| `POST /api/strategies/:id/versions/:version/backtests` | Run with required `marketDataSnapshotId`. |
| `POST /api/experiments/preview` | Preview a spec with required `marketDataSnapshotId`. |
| `POST /api/experiments` | Launch a spec with required `marketDataSnapshotId`. |

The JSON request envelope is 6 MiB so a maximum-size CSV plus metadata fits;
the CSV adapter independently enforces its 5 MiB limit.

## Dataset CLI

Every command emits `MarketDatasetCliResponse` version 1 or `CliError` version
1. The CLI calls the same application service as HTTP and the browser.

```powershell
npm run dataset -- capabilities
npm run dataset -- preview --provider csv-import --symbol AAPL --timeframe 1d --from 2025-01-01 --to 2025-12-31 --adjustment-status raw --csv-file .\aapl-daily.csv --provenance-manifest .\aapl-daily.provenance.json
npm run dataset -- import --preview-id PREVIEW_ID --name "AAPL daily raw"
npm run dataset -- ingest --provider csv-import --symbol AAPL --timeframe 1m --from 2025-03-10 --to 2025-03-10 --adjustment-status raw --csv-file .\aapl-minute.csv --name "AAPL minute raw"
npm run dataset -- list --provider-kind csv
npm run dataset -- status --dataset-id DATASET_ID
npm run dataset -- details --dataset-id DATASET_ID
npm run dataset -- quality --dataset-id DATASET_ID
npm run dataset -- snapshots --dataset-id DATASET_ID
npm run dataset -- snapshot-create --dataset-id DATASET_ID
npm run dataset -- snapshot-verify --dataset-id DATASET_ID --snapshot-id SNAPSHOT_ID
npm run dataset -- refresh-preview --dataset-id DATASET_ID --from 2025-01-01 --to 2025-12-31 --csv-file .\replacement.csv --provenance-manifest .\replacement.provenance.json
npm run dataset -- refresh --dataset-id DATASET_ID --preview-id PREVIEW_ID
```

Launch research explicitly:

```powershell
npm run strategy -- run --strategy sma-crossover --version 1 --snapshot-id SNAPSHOT_ID --starting-cash 10000 --parameters '{"fastPeriod":10,"slowPeriod":30}'
npm run experiment -- preview --spec '{"type":"parameter-sweep","strategyId":"sma-crossover","strategyVersion":1,"marketDataSnapshotId":"SNAPSHOT_ID","startingCash":10000,"searchSpace":{"fastPeriod":[5,10],"slowPeriod":[20,30]},"objective":"total-return"}'
```

## Known limitations

- Tiingo is EOD-only in this milestone and is tested with mocked official
  response fixtures when a credential is unavailable.
- CSV import records the user's adjustment declaration but cannot independently
  prove the upstream corporate-action methodology. A provenance manifest is a
  cross-checked declaration, not independent legal or market-data verification.
- The calendar is a carefully documented pinned adapter, not a live exchange
  notice feed; exceptional future closures require a versioned update.
- Data quality can detect suspicious jumps but cannot decide whether a jump is
  a legitimate event, bad data, or an omitted adjustment.
- The app does not stream quotes, execute at a broker, ingest news, or support
  multi-asset strategy inputs.
