'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dailyCsvFixture, invalidCsvFixture, minuteCsvFixture } = require('./marketDataTestFixtures');

let api;
let server;
let closeDatabase;
let initialize;
let temporaryDirectory;

test.before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-dataset-api-'));
  process.env.TRADING_DB_PATH = path.join(temporaryDirectory, 'test.db');
  process.env.TIINGO_API_KEY = '';
  process.env.TIINGO_SCHEDULER_ENABLED = 'false';
  ({ app: api, closeDatabase, initDB: initialize } = require('./index'));
  await initialize({ silent: true });
  await new Promise((resolve, reject) => {
    server = api.listen(0, '127.0.0.1', resolve);
    server.once('error', reject);
  });
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await closeDatabase?.();
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

function url(route) { return `http://127.0.0.1:${server.address().port}${route}`; }

async function json(route, options = {}) {
  const response = await fetch(url(route), options);
  return { response, payload: await response.json() };
}

function post(route, body) {
  return json(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function csvInput(csvText, overrides = {}) {
  return {
    providerId: 'csv-import', symbol: 'TEST', timeframe: '1d',
    startDate: '2025-01-06', endDate: '2025-01-10',
    timezone: 'America/New_York', session: 'us-equities-core',
    adjustmentStatus: 'raw', csvText, ...overrides
  };
}

function provenanceManifest(csvText) {
  return {
    contract: 'MarketDataProvenanceManifest', version: 1,
    sourceName: 'API provider export fixture', homepageUrl: 'https://provider.example/',
    sourceUrl: 'https://provider.example/exports/test.csv', termsUrl: 'https://provider.example/terms',
    retrievedAt: '2025-01-11T02:03:04.000Z', symbol: 'TEST', exchange: 'NASDAQ',
    timezone: 'America/New_York', timeframe: '1d', adjustmentPolicy: 'raw',
    checksum: { algorithm: 'sha256', value: crypto.createHash('sha256').update(csvText).digest('hex') },
    rowCount: 4, localResearchUsePermitted: true, localStoragePermitted: true,
    redistributionPolicy: 'restricted', importWarnings: [], licenseNotes: 'API fixture.'
  };
}

test('provider capabilities and daily/minute dataset API flows are versioned and quality-backed', async () => {
  const capabilities = await json('/api/market-data/providers');
  assert.equal(capabilities.response.status, 200);
  assert.equal(capabilities.payload.contract, 'MarketDataProviderCapabilityResponse');
  assert.equal(capabilities.payload.data.capabilities.providers.some(item => item.id === 'csv-import'), true);
  assert.equal(capabilities.payload.data.capabilities.providers.some(item => item.id === 'deterministic-demo' && item.kind === 'demo'), true);
  assert.equal(JSON.stringify(capabilities.payload).includes('Token '), false);

  const dailyCsv = dailyCsvFixture();
  const dailyPreview = await post('/api/datasets/preview', csvInput(dailyCsv, { provenanceManifest: provenanceManifest(dailyCsv) }));
  assert.equal(dailyPreview.response.status, 200);
  assert.equal(dailyPreview.payload.data.preview.canPersist, true);
  assert.equal(dailyPreview.payload.data.preview.quality.coverage.expectedBars, 4);
  assert.equal(dailyPreview.payload.data.preview.metadata.provenanceManifest.sourceName, 'API provider export fixture');
  const dailyImport = await post('/api/datasets/import', { previewId: dailyPreview.payload.data.preview.id, name: 'Daily API fixture' });
  assert.equal(dailyImport.response.status, 201);
  const daily = dailyImport.payload.data.dataset;
  assert.equal(daily.currentSnapshot.hash.length, 64);
  assert.equal(daily.sourceBadge, 'CSV import');
  assert.equal(daily.providerMetadata.provenanceManifest.termsUrl, 'https://provider.example/terms');

  const minutePreview = await post('/api/datasets/preview', csvInput(minuteCsvFixture(), {
    timeframe: '1m', startDate: '2025-03-10', endDate: '2025-03-10'
  }));
  assert.equal(minutePreview.payload.data.preview.quality.coverage.expectedBars, 390);
  const minuteImport = await post('/api/datasets/import', { previewId: minutePreview.payload.data.preview.id, name: 'Minute API fixture' });
  assert.equal(minuteImport.response.status, 201);
  assert.equal(minuteImport.payload.data.dataset.availableRange.barCount, 390);

  const list = await json('/api/datasets');
  assert.ok(list.payload.data.datasets.length >= 3, 'default demo plus daily and minute imports');
  const details = await json(`/api/datasets/${daily.id}?revisions=full`);
  assert.equal(details.payload.data.dataset.revisions.length, 1);
  const quality = await json(`/api/datasets/${minuteImport.payload.data.dataset.id}/quality`);
  assert.equal(quality.payload.data.quality.report.valid, true);
  assert.equal(quality.payload.data.quality.report.coverage.incompleteSessionCount, 0);
  const snapshots = await json(`/api/datasets/${daily.id}/snapshots`);
  assert.equal(snapshots.payload.data.snapshots.length, 1);
  const verified = await post(`/api/datasets/${daily.id}/snapshots/${daily.currentSnapshot.id}/verify`, {});
  assert.equal(verified.payload.data.verification.matches, true);
});

test('invalid CSV is previewed with useful diagnostics and cannot be persisted', async () => {
  const invalid = await post('/api/datasets/preview', csvInput(invalidCsvFixture(), {
    timeframe: '1m', startDate: '2025-03-10', endDate: '2025-03-10'
  }));
  assert.equal(invalid.response.status, 200);
  assert.equal(invalid.payload.data.preview.canPersist, false);
  assert.equal(invalid.payload.data.preview.id, null);
  const codes = new Set(invalid.payload.data.preview.quality.errors.map(item => item.code));
  assert.ok(codes.has('CONFLICTING_BAR_IDENTITY'));
  assert.ok(codes.has('MINUTE_BAR_SESSION_MISALIGNED'));
  const persistence = await post('/api/datasets/import', { previewId: '' });
  assert.equal(persistence.response.status, 404);
  assert.equal(persistence.payload.error.code, 'DATASET_PREVIEW_NOT_FOUND');
});

test('refresh creates a new revision and verifies an old snapshot against its associated revision', async () => {
  const preview = await post('/api/datasets/preview', csvInput(dailyCsvFixture({ symbol: 'MUTATE' }), { symbol: 'MUTATE' }));
  const imported = await post('/api/datasets/import', { previewId: preview.payload.data.preview.id, name: 'Mutation fixture' });
  const dataset = imported.payload.data.dataset;
  const oldSnapshot = dataset.currentSnapshot;
  const changed = dailyCsvFixture({ symbol: 'MUTATE' }).replace('103,104,101.75,102.75,1003', '103,110,101.75,109,1003');
  const refreshPreview = await post(`/api/datasets/${dataset.id}/refresh/preview`, {
    startDate: '2025-01-06', endDate: '2025-01-10', adjustmentStatus: 'raw', csvText: changed
  });
  assert.equal(refreshPreview.payload.data.preview.canPersist, true);
  const refreshed = await post(`/api/datasets/${dataset.id}/refresh`, { previewId: refreshPreview.payload.data.preview.id });
  assert.equal(refreshed.payload.data.dataset.revisionCount, 2);
  const verification = await post(`/api/datasets/${dataset.id}/snapshots/${oldSnapshot.id}/verify`, {});
  assert.equal(verification.payload.data.verification.matches, true);
  assert.equal(verification.payload.data.verification.counts.changed, 0);
  assert.equal(verification.payload.data.verification.comparedWithAssociatedRevision, true);
  assert.equal(verification.payload.data.verification.isCurrentRevision, false);
});
