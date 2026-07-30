'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createCsvMarketDataProvider } = require('./csvMarketDataProvider');
const { createDemoMarketDataProvider } = require('./demoMarketDataProvider');
const { MarketDataProviderRegistry } = require('./marketDataProvider');
const { validateMarketDataQuality } = require('./marketDataQuality');
const { createTiingoMarketDataProvider } = require('./tiingoMarketDataProvider');
const { dailyCsvFixture, invalidCsvFixture, minuteCsvFixture } = require('./marketDataTestFixtures');

const fixedNow = () => new Date('2026-07-18T12:00:00.000Z');

function request(overrides = {}) {
  return {
    symbol: 'TEST', timeframe: '1d', startDate: '2025-01-06', endDate: '2025-01-10',
    timezone: 'America/New_York', session: 'us-equities-core', adjustmentStatus: 'raw',
    ...overrides
  };
}

test('daily and minute CSV fixtures ingest deterministically and pass session coverage validation', async () => {
  const registry = new MarketDataProviderRegistry([createCsvMarketDataProvider({ now: fixedNow })]);
  const dailyFirst = await registry.ingest('csv-import', { ...request(), csvText: dailyCsvFixture() });
  const dailySecond = await registry.ingest('csv-import', { ...request(), csvText: dailyCsvFixture() });
  assert.deepEqual(dailySecond, dailyFirst);
  const dailyQuality = validateMarketDataQuality({ ...dailyFirst.request, bars: dailyFirst.bars, parseIssues: dailyFirst.parseIssues });
  assert.equal(dailyQuality.valid, true);
  assert.equal(dailyQuality.coverage.expectedBars, 4);
  assert.equal(dailyQuality.coverage.missingBars, 0);

  const minute = await registry.ingest('csv-import', {
    ...request({ timeframe: '1m', startDate: '2025-03-10', endDate: '2025-03-10' }),
    csvText: minuteCsvFixture()
  });
  const minuteQuality = validateMarketDataQuality({ ...minute.request, bars: minute.bars, parseIssues: minute.parseIssues });
  assert.equal(minute.bars.length, 390);
  assert.equal(minuteQuality.valid, true);
  assert.equal(minuteQuality.coverage.expectedBars, 390);
  assert.equal(minuteQuality.coverage.incompleteSessionCount, 0);
});

test('invalid, duplicate, conflicting, and session-misaligned CSV bars produce useful evidence', async () => {
  const registry = new MarketDataProviderRegistry([createCsvMarketDataProvider({ now: fixedNow })]);
  const ingestion = await registry.ingest('csv-import', {
    ...request({ timeframe: '1m', startDate: '2025-03-10', endDate: '2025-03-10' }),
    csvText: invalidCsvFixture()
  });
  const quality = validateMarketDataQuality({ ...ingestion.request, bars: ingestion.bars, parseIssues: ingestion.parseIssues });
  const codes = new Set(quality.errors.map(item => item.code));
  assert.equal(quality.valid, false);
  assert.ok(codes.has('CONFLICTING_BAR_IDENTITY'));
  assert.ok(codes.has('NON_MONOTONIC_TIMESTAMPS'));
  assert.ok(codes.has('MINUTE_BAR_SESSION_MISALIGNED'));
  assert.ok(codes.has('SYMBOL_MISMATCH'));
  assert.ok(codes.has('INVALID_OHLC_RELATIONSHIP'));
  assert.ok(codes.has('NEGATIVE_VOLUME'));
  assert.ok(quality.warnings.some(item => item.code === 'INCOMPLETE_MINUTE_SESSIONS'));
});

test('demo capability is unmistakably synthetic and the Tiingo adapter maps cached raw and adjusted fields without credentials', async () => {
  const demo = createDemoMarketDataProvider({ now: fixedNow });
  assert.equal(demo.capability().kind, 'demo');
  assert.deepEqual(demo.capability().adjustmentStatuses, ['demo']);

  const calls = [];
  const cacheService = {
    credentialConfigured: () => true,
    hasCachedData: () => true,
    acquire: async input => {
      calls.push(input);
      return {
        request: { ...input, startDate: '2025-01-06', endDate: '2025-01-06' },
        rows: [{
          symbol: 'AAPL', sessionDate: '2025-01-06', open: 100, high: 102, low: 99, close: 101, volume: 1000,
          adjOpen: 50, adjHigh: 51, adjLow: 49.5, adjClose: 50.5, adjVolume: 2000,
          splitFactor: 2, divCash: 0, retrievedAt: fixedNow().toISOString(),
          responseHash: 'a'.repeat(64), rowHash: 'b'.repeat(64), acquisitionId: 'tca_fixture'
        }],
        cache: { mode: input.cacheMode, status: 'hit', upstreamRequestCount: 0, networkIntervals: [], acquisitions: [], coverageIntervals: [{ startDate: '2025-01-06', endDate: '2025-01-06' }] }
      };
    }
  };
  const provider = createTiingoMarketDataProvider({ cacheService });
  const registry = new MarketDataProviderRegistry([provider]);
  const raw = await registry.ingest('tiingo-eod', request({ symbol: 'AAPL' }));
  const adjusted = await registry.ingest('tiingo-eod', request({ symbol: 'AAPL', adjustmentStatus: 'provider-adjusted' }));
  assert.equal(raw.bars[0].open, 100);
  assert.equal(adjusted.bars[0].open, 50);
  assert.equal(adjusted.adjustment.status, 'provider-adjusted');
  assert.equal(calls.length, 2);
  assert.equal(raw.metadata.cache.upstreamRequestCount, 0);
  assert.equal(JSON.stringify({ capability: provider.capability(), raw, adjusted }).includes('unit-test-secret'), false);
  assert.equal(Object.hasOwn(provider.capability(), 'apiKey'), false);
  assert.equal(provider.capability().environmentVariable, 'TIINGO_API_KEY');
});

test('provider manifest reports configuration and rejects ambiguous adjustment or unsupported timeframe requests', async () => {
  const registry = new MarketDataProviderRegistry([
    createCsvMarketDataProvider({ now: fixedNow }),
    createTiingoMarketDataProvider({ cacheService: {
      credentialConfigured: () => false,
      hasCachedData: () => false,
      acquire: async () => { throw new Error('not configured'); }
    } })
  ]);
  const manifest = registry.capabilities();
  assert.equal(manifest.version, 1);
  assert.equal(manifest.providers.find(item => item.id === 'tiingo-eod').configured, false);
  await assert.rejects(() => registry.ingest('csv-import', { ...request(), adjustmentStatus: '', csvText: dailyCsvFixture() }), error => error.apiCode === 'INVALID_PROVIDER_REQUEST');
  await assert.rejects(() => registry.ingest('tiingo-eod', request({ timeframe: '1m' })), error => error.apiCode === 'MARKET_DATA_PROVIDER_NOT_CONFIGURED' || error.apiCode === 'INVALID_PROVIDER_REQUEST');
});

test('CSV provenance manifests are normalized, cross-checked, and preserved without upgrading the CSV source label', async () => {
  const csvText = dailyCsvFixture();
  const checksum = crypto.createHash('sha256').update(csvText).digest('hex');
  const provenanceManifest = {
    contract: 'MarketDataProvenanceManifest',
    version: 1,
    sourceName: 'Licensed provider export fixture',
    homepageUrl: 'https://provider.example/',
    sourceUrl: 'https://provider.example/exports/aapl.csv',
    termsUrl: 'https://provider.example/terms',
    retrievedAt: '2025-01-11T02:03:04.000Z',
    symbol: 'TEST',
    exchange: 'NASDAQ',
    timezone: 'America/New_York',
    timeframe: '1d',
    adjustmentPolicy: 'raw',
    checksum: { algorithm: 'sha256', value: checksum },
    rowCount: 4,
    localResearchUsePermitted: true,
    localStoragePermitted: true,
    redistributionPolicy: 'restricted',
    importWarnings: ['Fixture only.'],
    licenseNotes: 'Local research fixture.'
  };
  const registry = new MarketDataProviderRegistry([createCsvMarketDataProvider({ now: fixedNow })]);
  const ingestion = await registry.ingest('csv-import', { ...request(), csvText, provenanceManifest });

  assert.equal(ingestion.provider.kind, 'csv');
  assert.equal(ingestion.metadata.provenanceManifest.sourceName, provenanceManifest.sourceName);
  assert.equal(ingestion.metadata.provenanceManifest.checksum.value, checksum);
  assert.equal(ingestion.metadata.provenanceManifestHash.length, 64);
  assert.equal(ingestion.bars.every(bar => bar.provenance.provenanceManifestHash === ingestion.metadata.provenanceManifestHash), true);

  await assert.rejects(() => registry.ingest('csv-import', {
    ...request(), csvText, provenanceManifest: { ...provenanceManifest, rowCount: 5, symbol: 'OTHER' }
  }), error => error.apiCode === 'CSV_INVALID_PROVENANCE_MANIFEST'
    && error.details.some(item => item.field === 'rowCount')
    && error.details.some(item => item.field === 'symbol'));
});
