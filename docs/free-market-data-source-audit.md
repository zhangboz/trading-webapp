# Free historical US market-data source audit

Audit date: 2026-07-19

## Outcome

**Outcome B: no examined source passed every anonymous-access, legal, and technical requirement.**

No external market bars were downloaded or placed in the Dataset Catalog. Two
small requests to documented Nasdaq Data Link WIKI endpoints returned only HTTP
403 error responses requiring an API key; those responses contained no market
data and were not stored. Stooq was not queried because no authoritative terms
granting the required automated download and local-storage rights could be
located.

The no-key approval gate required all of the following:

1. no login, account, personal API key, trial, subscription, or agreement
   acceptance;
2. an official, documented download/API route rather than scraping or an
   undocumented endpoint;
3. terms that clearly permit automated retrieval, local research, and local
   storage;
4. sufficiently documented US stock/ETF daily OHLCV and adjustment semantics;
5. provenance strong enough to label the bars as genuinely external historical
   data.

Ambiguous rights are treated as unresolved, not as permission.

## Candidate summary

| Candidate | Anonymous/keyless | Local rights clear | Technically suitable | Decision |
| --- | --- | --- | --- | --- |
| Nasdaq Data Link WIKI EOD | No in live verification | Public-domain description is strong | Stale but structurally suitable | Rejected for no-key goal |
| Stooq | Download route is advertised, but current access is operationally uncertain | No authoritative grant located | Likely daily OHLCV; adjustment semantics unclear | Unresolved; not queried |
| NYSE historical products | No; purchase/agreement/credentials | Contract-specific | Rich exchange data, not a free per-symbol bootstrap | Rejected |
| SEC EDGAR/open data | Yes | Yes for public filing data | Does not provide exchange OHLCV | Rejected as unsuitable |
| CRSP via CRSP/WRDS | No; subscription and secure access | Subscription-specific | Excellent research data | Rejected |
| Plotly static Apple sample | Yes | Repository is MIT, underlying data origin is unknown | One short AAPL sample only | Unresolved |
| Yahoo Finance/yfinance routes | Operationally inconsistent | Exact automated-use rights are not clear | Common schema, weak official API provenance | Rejected without access |

## 1. Nasdaq Data Link WIKI EOD

- **Official homepage:** <https://data.nasdaq.com/>
- **Official documentation:**
  - <https://docs.data.nasdaq.com/v1.0/docs/in-depth-usage>
  - <https://docs.data.nasdaq.com/docs/rate-limits-1>
  - <https://docs.data.nasdaq.com/docs/data-organization>
- **Documented URL formats:**
  - Time series:
    `https://data.nasdaq.com/api/v3/datasets/WIKI/{TICKER}.csv?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD`
  - Table:
    `https://data.nasdaq.com/api/v3/datatables/WIKI/PRICES.csv?ticker={TICKER}&date.gte=YYYY-MM-DD&date.lte=YYYY-MM-DD&qopts.columns=...`
- **Login/API key:** Nasdaq documents anonymous Tables API rate limits of 20
  calls per 10 minutes and 50 calls per day, but both bounded WIKI routes tested
  on 2026-07-19 returned HTTP 403. The table response was `QEPx04` and explicitly
  required a valid API key. The legacy time-series route was also denied.
- **Instruments/date coverage:** the legacy documentation describes end-of-day
  prices, dividends, and splits for thousands of US companies. The archive is
  stale and ends in March 2018; ticker start dates vary. It is not a current-data
  bootstrap and does not provide a point-in-time security master.
- **Resolution:** daily only for the evaluated WIKI prices table.
- **Schema:** `ticker`, `date`, raw `open/high/low/close/volume`,
  `ex-dividend`, `split_ratio`, and adjusted
  `adj_open/adj_high/adj_low/adj_close/adj_volume`.
- **Adjustment behavior:** separate raw and adjusted fields exist, but the
  legacy documentation reviewed does not provide a sufficiently detailed
  corporate-action methodology for this application to infer or recompute it.
- **Update frequency/rates:** no longer updated. Current anonymous Tables API
  limits are documented, but WIKI itself denied anonymous access.
- **Terms/license:**
  - The official legacy WIKI description says the community-curated database
    was released into the public domain:
    <https://docs.data.nasdaq.com/v1.0/docs/in-depth-usage>
  - Current general data terms:
    <https://data.nasdaq.com/terms>
- **Local research/storage/redistribution:** the WIKI-specific public-domain
  statement is favorable. The blocker for outcome A is access: the official
  endpoint currently requires an account key. Current Nasdaq terms also apply
  restrictions to licensed commercial products, so other Data Link products
  must be evaluated under their own product/order terms.
- **Operational concerns:** legacy documentation, stale data, inconsistent
  anonymous-rate documentation versus observed authorization behavior, no
  current corrections, and survivorship/universe limitations.
- **Decision:** **rejected for the anonymous no-key goal**. It remains a possible
  free-key archive after the user independently creates a Data Link account and
  verifies WIKI entitlement.

## 2. Stooq

- **Official homepage:** <https://stooq.com/>
- **Official documentation:** no stable English API specification or licensing
  page was located. The site required JavaScript/browser verification during
  this audit.
- **Commonly advertised download format:**
  `https://stooq.com/q/d/l/?s={ticker}.us&i=d` with optional date parameters.
  This format is widely used by third-party libraries, but no current official
  API contract was located.
- **Login/API key:** historically anonymous; current user reports and tooling
  indicate CAPTCHA or generated access-token behavior may be required. This was
  not bypassed or reverse engineered.
- **Instruments/date coverage:** third-party documentation reports US stocks and
  ETFs with long daily histories, with ticker-dependent coverage. That claim
  could not be elevated to authoritative provenance during this audit.
- **Resolution:** daily downloads are commonly documented; bulk intraday files
  are outside this goal and were not investigated.
- **Schema:** commonly `Date,Open,High,Low,Close,Volume`.
- **Adjustment behavior:** not authoritatively documented. It is unclear whether
  each US series is raw, split-adjusted, or split-and-dividend-adjusted, and
  whether volume is adjusted consistently.
- **Update frequency/rates:** not authoritatively documented. There is no stable
  published rate-limit contract available in the material reviewed.
- **Terms/license URL:** none located that clearly grants automated retrieval,
  local copying, and the requested research use.
- **Local research/storage/redistribution:** unresolved. A visible download
  button is not a license grant, and third-party library usage is not proof of
  permission.
- **Operational concerns:** bot verification, possible access-token changes,
  absent API stability guarantees, unclear adjustments, and no clear license or
  redistribution statement.
- **Decision:** **unresolved; not downloaded and not integrated**.

## 3. Official NYSE historical products

- **Official product pages:**
  - <https://www.nyse.com/data-products/catalog/taq-nyse-closing-prices>
  - <https://www.nyse.com/data-products/catalog/daily-taq>
  - <https://www.nyse.com/market-data/pricing-policies-contracts-guidelines>
- **Technical specification:**
  <https://www.nyse.com/publicdocs/nyse/data/Daily_TAQ_Client_Spec_v4.2.pdf>
- **Download/API format:** licensed files are delivered through managed file
  transfer or NYSE/AWS delivery. There is no anonymous documented per-ticker
  daily OHLCV API. Public sample-file links are samples, not a complete starter
  universe or a general license.
- **Login/API key:** an order, executed agreement, approval, and credentials are
  required for the historical products reviewed.
- **Instruments/date coverage:** Daily TAQ covers US consolidated trades and
  quotes from 1993 onward. TAQ Closing Prices contains exchange OHLC/last and
  total volume, with history from 2001 for covered NYSE-group securities.
- **Resolution/schema:** transaction/quote files or daily closing-price files;
  schemas are product-specific and substantially richer than six-column OHLCV.
- **Adjustment behavior:** exchange as-traded/closing data; corporate-action
  normalization is not silently supplied as a back-adjusted OHLCV series.
- **Update frequency/rates:** daily/T+1 file delivery under the purchased
  product contract. SFTP/AWS operational limits are customer-specific.
- **Terms/license:** product agreements and market-data policies on the pricing,
  policies, contracts, and guidelines page above.
- **Local research/storage/redistribution:** only as permitted by the executed
  agreement. The specification states internal database storage for licensed
  customers; redistribution requires additional rights.
- **Operational concerns:** purchase, contracting, credentials, large files,
  specialist normalization, and exchange-use reporting obligations.
- **Decision:** **rejected**. It violates the no-purchase, no-agreement, no-login
  gate.

## 4. US government data (SEC EDGAR)

- **Official homepage/documentation:**
  <https://www.sec.gov/search-filings/edgar-application-programming-interfaces>
- **Exact API formats:**
  - `https://data.sec.gov/submissions/CIK##########.json`
  - `https://data.sec.gov/api/xbrl/companyfacts/CIK##########.json`
  - nightly bulk filing/XBRL ZIP archives documented on the same page.
- **Login/API key:** none. Automated users must follow the SEC developer and
  fair-access policies.
- **Instruments/date coverage:** public-company filings and XBRL facts, not
  exchange price histories.
- **Resolution/schema:** filing events and financial-statement facts; there are
  no daily or intraday OHLCV bars.
- **Adjustment behavior:** not applicable.
- **Update frequency/rates:** submissions and XBRL are updated throughout the
  day; bulk archives are refreshed nightly. Fair-access limits apply.
- **Terms/license:** SEC public-access policies linked from its developer pages.
- **Local research/storage/redistribution:** public filing data is broadly
  usable, subject to the SEC access policies and third-party identifiers.
- **Operational concerns:** joining filings to market prices would still require
  a separate licensed price source.
- **Decision:** **rejected as technically unsuitable**, despite excellent
  anonymous and public access.

## 5. CRSP / WRDS academic archives

- **Official product/access pages:**
  - <https://www.crsp.org/research/>
  - <https://www.crsp.org/subscription-information/>
  - <https://www.crsp.org/policies-statements/>
- **Download/API format:** secure CRSP delivery, SFTP/MOVEit, or authenticated
  WRDS access for subscribers. Exact routes depend on the institutional
  subscription.
- **Login/API key:** subscription and secure account access are required.
- **Instruments/date coverage:** research-quality US stock data back to 1925 in
  the broadest products, including identifiers, delistings, distributions,
  prices, returns, and volume.
- **Resolution:** daily and monthly products.
- **Schema/adjustment behavior:** rich CRSP-specific files with prices, returns,
  distributions, split factors, delisting events, and permanent identifiers.
  Semantics are documented but not a simple anonymous OHLCV API.
- **Update frequency/rates:** periodic subscriber releases; delivery controls
  are subscription-specific.
- **Terms/license:** CRSP states that product use is governed by the subscriber's
  Standard Data Subscription Agreement and that non-subscribers need permission.
- **Local research/storage/redistribution:** contract-specific; redistribution
  is not generally granted by public website access.
- **Operational concerns:** institutional eligibility/cost, large files,
  proprietary identifiers, and contractual restrictions.
- **Decision:** **rejected** for the no-account/no-subscription gate.

## 6. Clearly licensed static-dataset candidate: Plotly Apple sample

- **Official repository:** <https://github.com/plotly/datasets>
- **Exact download URL:**
  `https://raw.githubusercontent.com/plotly/datasets/master/finance-charts-apple.csv`
- **Login/API key:** none.
- **Instruments/date coverage:** AAPL only, roughly 2015-02 through 2017-02.
- **Resolution/schema:** daily date, Apple OHLC, volume, and an adjusted column.
- **Adjustment behavior:** the adjusted column's corporate-action method is not
  documented.
- **Update frequency/rates:** static sample; GitHub request limits apply.
- **Terms/license:** the repository is MIT licensed, but its own dataset index
  lists the finance sample's origin as `Unknown`.
- **Local research/storage/redistribution:** the repository license is clear for
  repository content, but it does not establish that the underlying market data
  was contributed with transferable rights or explain its upstream source.
- **Operational concerns:** unknown origin, only one short stale series,
  ambiguous adjustments, and sample-oriented curation.
- **Decision:** **unresolved and technically inadequate**. It is not imported or
  relabeled as real historical data.

## 7. Yahoo Finance / yfinance

- **Official homepage:** <https://finance.yahoo.com/>
- **Official supported API/download documentation:** none located that clearly
  authorizes the undocumented chart/download endpoints used by community
  wrappers for this automated local ingestion scenario.
- **Exact URL format:** intentionally omitted because the routes evaluated by
  community tools are not an official stable API contract.
- **Login/API key:** behavior has changed over time and can involve cookies,
  crumb tokens, consent, or throttling.
- **Coverage/schema:** broad daily OHLCV and adjusted close are commonly exposed
  by the website, but that does not establish authorized automated reuse.
- **Adjustment behavior:** wrapper-specific choices can silently combine
  adjusted and unadjusted fields.
- **Update frequency/rates:** undocumented and operationally unstable.
- **Terms/license:** Yahoo product/site terms do not clearly grant the exact
  automated extraction, storage, and redistribution rights required by this
  gate.
- **Decision:** **rejected without access**. No cookies, sessions, or unofficial
  endpoints were inspected.

## Prepared provider-export path

The existing CSV adapter now accepts an optional
`MarketDataProvenanceManifest` version 1. The adapter keeps the dataset labeled
**CSV IMPORT**; a manifest does not automatically promote it to real-provider
status. Before preview persistence, the server validates and cross-checks:

- source name, source URL, terms URL, and source retrieval timestamp;
- symbol, optional exchange, `America/New_York`, timeframe, and explicit
  adjustment policy;
- SHA-256 of the exact CSV bytes and the submitted data-row count;
- declarations that local research and local storage are permitted;
- redistribution policy, import warnings, and license notes.

The API accepts the JSON object as `provenanceManifest` in
`POST /api/datasets/preview`. The CLI accepts:

```powershell
npm run dataset -- preview `
  --provider csv-import `
  --symbol AAPL `
  --timeframe 1d `
  --from 2019-01-01 `
  --to 2024-12-31 `
  --adjustment-status provider-adjusted `
  --csv-file C:\path\provider-export.csv `
  --provenance-manifest C:\path\provider-export.provenance.json
```

Use `Get-FileHash -Algorithm SHA256` on Windows to calculate the checksum. The
manifest `rowCount` excludes the CSV header. Credentials, tokens, cookies, and
account identifiers must never be placed in the CSV or manifest.

## Ranked free-key options

### 1. Tiingo (recommended next)

- **Why first:** the repository already has a tested `tiingo-eod` adapter, so no
  new provider code is needed after authorization.
- **Official docs:** <https://www.tiingo.com/documentation/end-of-day>
- **Free tier:** <https://www.tiingo.com/about/pricing> documents 500 unique
  symbols/month, 50 requests/hour, 1,000 requests/day, 1 GB/month, and 30+ years
  of history for the Starter tier.
- **Adjustments:** raw OHLCV plus fully adjusted OHLCV; Tiingo documents split
  and dividend adjustment following the referenced CRSP-style method.
- **License limitation:** Starter data is for internal/personal use, not display
  or sharing with other people or organizations. Tiingo attribution is required
  for integrations.
- **Smallest user action:** independently create a free Tiingo account, review
  and accept its terms, obtain the token, set `TIINGO_API_KEY` only in the API
  process environment, and restart the server. Do not send the token through
  chat or place it in a file committed to Git.

### 2. Alpha Vantage

- **Official docs:** <https://www.alphavantage.co/documentation/>
- **Free quota:** <https://www.alphavantage.co/support/> documents up to 25 API
  requests per day.
- **Coverage:** daily US/global equity OHLCV; the current free daily endpoint is
  limited to the latest 100 points, while full daily history is documented as a
  premium-key feature.
- **Adjustments:** official support documentation says adjusted endpoints apply
  both splits and cash dividends to OHLC and volume; raw variants are also
  available.
- **Smallest user action:** independently request a free key with an email and
  agree to Alpha Vantage's terms. A new isolated adapter would still be needed,
  and the free 100-point daily depth is below this goal's preferred 5-10 years.

### 3. Nasdaq Data Link

- **Official docs:** <https://docs.data.nasdaq.com/docs/getting-started>
- **Free-key access:** account/API-key registration is required for the WIKI
  routes tested. Authenticated free-data limits are documented separately from
  anonymous limits.
- **Coverage:** WIKI is a stale public-domain archive ending in 2018. Nasdaq's
  current comprehensive US EOD product is QuoteMedia EOD and is listed as
  premium.
- **Adjustments:** WIKI exposes separate raw and adjusted OHLCV plus dividend and
  split fields, but its adjustment methodology is less clearly documented than
  Tiingo's.
- **Smallest user action:** independently create a free Data Link account,
  obtain a key, and verify WIKI entitlement before any adapter work. It is useful
  for historical reproducibility, not current updates.

## Remaining research limitations

- The approved/no-key result can change if providers publish new terms or alter
  authentication. Re-run this audit before enabling any unresolved source.
- A ticker-only starter universe has survivorship bias and omits delisted
  securities, historical constituents, symbol changes, and corporate actions
  not captured by the chosen adjustment policy.
- Provider adjustments can be revised after late split/dividend corrections.
  Immutable snapshots preserve what was retrieved, not an eternal claim of
  upstream correctness.
- Exchange, currency, listing venue, and security-type metadata must be checked
  before mixing instruments or interpreting benchmark results.
