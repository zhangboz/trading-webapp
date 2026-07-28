'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const initSqlJs = require('sql.js');
const { MarketDataProviderRegistry } = require('./marketDataProvider');
const { createTiingoCacheService, LOCAL_LIMITS } = require('./tiingoCacheService');
const { applyTiingoCacheSchema } = require('./tiingoCacheSchema');
const { createTiingoMarketDataProvider } = require('./tiingoMarketDataProvider');

const FIXED_NOW = '2026-07-20T23:00:00.000Z';

function response(body, { status = 200, headers = {} } = {}) {
  const normalized = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => normalized.get(String(name).toLowerCase()) || null },
    text: async () => typeof body === 'string' ? body : JSON.stringify(body)
  };
}

function row(date, seed = 1) {
  return {
    date: `${date}T00:00:00.000Z`,
    open: 100 + seed,
    high: 102 + seed,
    low: 99 + seed,
    close: 101 + seed,
    volume: 1_000_000 + seed,
    adjOpen: 50 + seed,
    adjHigh: 51 + seed,
    adjLow: 49 + seed,
    adjClose: 50.5 + seed,
    adjVolume: 2_000_000 + seed,
    splitFactor: 1,
    divCash: seed % 2 ? 0 : 0.25
  };
}

function rowsBetween(startDate, endDate) {
  const rows = [];
  const cursor = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  for (let seed = 1; cursor <= end; seed += 1, cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    rows.push(row(cursor.toISOString().slice(0, 10), seed));
  }
  return rows;
}

async function databaseHarness({ bytes = null, fetchImpl, apiKey = 'test-token-never-persist', now = FIXED_NOW } = {}) {
  const SQL = await initSqlJs();
  const db = bytes ? new SQL.Database(bytes) : new SQL.Database();
  applyTiingoCacheSchema(db);
  const queryAll = (sql, params = []) => {
    const stmt = db.prepare(sql);
    try {
      if (params.length) stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally { stmt.free(); }
  };
  const queryOne = (sql, params = []) => queryAll(sql, params)[0] || null;
  const runSQL = (sql, params = []) => { db.run(sql, params); return { changes: db.getRowsModified() }; };
  const write = work => {
    db.run('BEGIN IMMEDIATE TRANSACTION');
    try { const result = work(); db.run('COMMIT'); return result; }
    catch (error) { db.run('ROLLBACK'); throw error; }
  };
  const calls = [];
  const wrappedFetch = fetchImpl || (async (url, options) => {
    calls.push({ url, options });
    const parsed = new URL(url);
    return response(rowsBetween(parsed.searchParams.get('startDate'), parsed.searchParams.get('endDate')));
  });
  const service = createTiingoCacheService({
    queryAll, queryOne, runSQL, write,
    fetchImpl: async (url, options) => {
      if (fetchImpl) calls.push({ url, options });
      return wrappedFetch(url, options);
    },
    apiKey,
    now: () => new Date(now)
  });
  return { SQL, db, queryAll, queryOne, runSQL, write, calls, service };
}

function request(overrides = {}) {
  return {
    symbol: 'SPY',
    startDate: '2025-01-02',
    endDate: '2025-01-10',
    cacheMode: 'cache-first',
    ...overrides
  };
}

test('identical and contained ranges are cache hits, overlaps fetch only uncovered intervals, and raw/adjusted reuse one response', async () => {
  const harness = await databaseHarness();
  const cache = harness.service;
  await cache.acquire(request());
  await cache.acquire(request());
  await cache.acquire(request({ startDate: '2025-01-04', endDate: '2025-01-08' }));

  const registry = new MarketDataProviderRegistry([createTiingoMarketDataProvider({ cacheService: cache })]);
  const adjusted = await registry.ingest('tiingo-eod', {
    ...request({ startDate: '2025-01-04', endDate: '2025-01-08' }),
    timeframe: '1d', timezone: 'America/New_York', session: 'us-equities-core', adjustmentStatus: 'provider-adjusted'
  });
  assert.equal(adjusted.bars[0].open, 53);
  assert.equal(harness.calls.length, 1);

  await cache.acquire(request({ startDate: '2025-01-06', endDate: '2025-01-15' }));
  assert.equal(harness.calls.length, 2);
  const secondUrl = new URL(harness.calls[1].url);
  assert.equal(secondUrl.searchParams.get('startDate'), '2025-01-11');
  assert.equal(secondUrl.searchParams.get('endDate'), '2025-01-15');
  assert.equal(secondUrl.searchParams.has('token'), false);
  assert.equal(secondUrl.searchParams.has('apiKey'), false);
  assert.equal(harness.calls[0].url.includes('test-token-never-persist'), false);
  assert.equal(harness.calls[0].options.headers.Authorization, 'Token test-token-never-persist');

  const report = cache.acquisitionReport();
  assert.equal(report.ledger.reduce((sum, item) => sum + item.upstreamRequestCount, 0), 2);
  assert.equal(JSON.stringify(report).includes('test-token-never-persist'), false);
  harness.db.close();
});

test('successful empty coverage is durable and prevents repeated missing-session requests', async () => {
  const harness = await databaseHarness({ fetchImpl: async () => response([]) });
  const first = await harness.service.acquire(request());
  const second = await harness.service.acquire(request());
  assert.equal(first.rows.length, 0);
  assert.equal(second.rows.length, 0);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.service.estimate(request()).estimatedUpstreamRequests, 0);
  harness.db.close();
});

test('simultaneous identical requests coalesce and different requests never exceed one concurrent upstream call', async () => {
  let active = 0;
  let maximumActive = 0;
  const harness = await databaseHarness({
    fetchImpl: async url => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active -= 1;
      const parsed = new URL(url);
      return response([row(parsed.searchParams.get('startDate'))]);
    }
  });
  await Promise.all([harness.service.acquire(request()), harness.service.acquire(request())]);
  assert.equal(harness.calls.length, 1);
  await Promise.all([
    harness.service.acquire(request({ symbol: 'QQQ' })),
    harness.service.acquire(request({ symbol: 'AAPL' }))
  ]);
  assert.equal(harness.calls.length, 3);
  assert.equal(maximumActive, 1);
  harness.db.close();
});

test('cache survives a database restart and remains usable without a credential or network', async () => {
  const first = await databaseHarness();
  await first.service.acquire(request());
  const bytes = first.db.export();
  first.db.close();

  let networkCalls = 0;
  const restarted = await databaseHarness({
    bytes,
    apiKey: null,
    fetchImpl: async () => { networkCalls += 1; throw new Error('offline'); }
  });
  const cached = await restarted.service.acquire(request({ cacheMode: 'cache-first' }));
  assert.equal(cached.rows.length, 9);
  assert.equal(cached.cache.upstreamRequestCount, 0);
  assert.equal(networkCalls, 0);
  assert.equal(restarted.service.cacheStatus().credentialConfigured, false);
  restarted.db.close();
});

test('HTTP 429 is recorded once, respects Retry-After, blocks later calls, and never exposes the credential', async () => {
  const harness = await databaseHarness({
    fetchImpl: async () => response('rate limited', { status: 429, headers: { 'Retry-After': '120' } })
  });
  await assert.rejects(() => harness.service.acquire(request({ cacheMode: 'force-revalidate' })), error => {
    assert.equal(error.apiCode, 'MARKET_DATA_PROVIDER_RATE_LIMITED');
    assert.equal(error.details.upstreamStatus, 429);
    assert.equal(JSON.stringify(error).includes('test-token-never-persist'), false);
    return true;
  });
  await assert.rejects(() => harness.service.acquire(request({ symbol: 'QQQ', cacheMode: 'force-revalidate' })), error => error.apiCode === 'TIINGO_LOCAL_BUDGET_EXHAUSTED');
  assert.equal(harness.calls.length, 1);
  const report = harness.service.acquisitionReport();
  assert.equal(report.ledger[0].status, 'rate-limited');
  assert.match(report.ledger[0].retryDecision, /not-retried/);
  assert.equal(JSON.stringify(report).includes('test-token-never-persist'), false);
  harness.db.close();
});

test('app-local hourly budget exhaustion prevents network access and estimate reports the block', async () => {
  const harness = await databaseHarness();
  for (let index = 0; index < LOCAL_LIMITS.rollingHourRequests; index += 1) {
    harness.runSQL(`INSERT INTO tiingo_request_ledger (
      request_time, provider, symbol, requested_start_date, requested_end_date, mode,
      cache_status, upstream_request_count, status, response_bytes, retry_decision, new_symbol
    ) VALUES (?, 'tiingo-eod', 'SPY', '2025-01-02', '2025-01-10', 'force-revalidate', 'network-miss', 1, 'success', 0, 'not-needed', 0)`, [FIXED_NOW]);
  }
  const estimate = harness.service.estimate(request({ cacheMode: 'force-revalidate' }));
  assert.equal(estimate.allowedByLocalBudget, false);
  assert.ok(estimate.blockingReasons.includes('rolling-hour-request-limit'));
  await assert.rejects(() => harness.service.acquire(request({ cacheMode: 'force-revalidate' })), error => error.apiCode === 'TIINGO_LOCAL_BUDGET_EXHAUSTED');
  assert.equal(harness.calls.length, 0);
  harness.db.close();
});

test('daily, monthly-symbol, and monthly-byte safety limits are independently enforced', async () => {
  const daily = await databaseHarness();
  for (let index = 0; index < LOCAL_LIMITS.dailyRequests; index += 1) {
    daily.runSQL(`INSERT INTO tiingo_request_ledger (
      request_time, provider, symbol, requested_start_date, requested_end_date, mode,
      cache_status, upstream_request_count, status, response_bytes, retry_decision, new_symbol
    ) VALUES ('2026-07-20T01:00:00.000Z', 'tiingo-eod', 'SPY', '2025-01-02', '2025-01-10',
      'force-revalidate', 'network-miss', 1, 'success', 0, 'not-needed', 0)`);
  }
  assert.ok(daily.service.estimate(request({ cacheMode: 'force-revalidate' })).blockingReasons.includes('daily-request-limit'));
  daily.db.close();

  const symbols = await databaseHarness();
  for (let index = 0; index < LOCAL_LIMITS.monthlyUniqueSymbols; index += 1) {
    symbols.runSQL(`INSERT INTO tiingo_request_ledger (
      request_time, provider, symbol, requested_start_date, requested_end_date, mode,
      cache_status, upstream_request_count, status, response_bytes, retry_decision, new_symbol
    ) VALUES ('2026-07-01T01:00:00.000Z', 'tiingo-eod', ?, '2025-01-02', '2025-01-10',
      'force-revalidate', 'network-miss', 1, 'success', 0, 'not-needed', 1)`, [`T${index}`]);
  }
  assert.ok(symbols.service.estimate(request({ symbol: 'QQQ', cacheMode: 'force-revalidate' })).blockingReasons.includes('monthly-unique-symbol-limit'));
  symbols.db.close();

  const bytes = await databaseHarness();
  bytes.runSQL(`INSERT INTO tiingo_request_ledger (
    request_time, provider, symbol, requested_start_date, requested_end_date, mode,
    cache_status, upstream_request_count, status, response_bytes, retry_decision, new_symbol
  ) VALUES ('2026-07-01T01:00:00.000Z', 'tiingo-eod', 'SPY', '2025-01-02', '2025-01-10',
    'force-revalidate', 'network-miss', 1, 'success', ?, 'not-needed', 0)`, [LOCAL_LIMITS.monthlyResponseBytes]);
  assert.ok(bytes.service.estimate(request({ cacheMode: 'force-revalidate' })).blockingReasons.includes('monthly-response-byte-limit'));
  bytes.db.close();
});

test('force revalidation updates cache content while producing explicit comparison evidence', async () => {
  let revision = 0;
  const harness = await databaseHarness({
    fetchImpl: async () => {
      revision += 1;
      return response([row('2025-01-02', revision)]);
    }
  });
  await harness.service.acquire(request());
  const refreshed = await harness.service.acquire(request({ cacheMode: 'force-revalidate' }));
  assert.equal(refreshed.cache.acquisitions[0].changes.changed, 1);
  assert.equal(refreshed.cache.acquisitions[0].changes.removed, 0);
  assert.equal(refreshed.rows[0].open, 102);
  assert.equal(harness.service.verifyCache('SPY').valid, true);
  harness.db.close();
});
