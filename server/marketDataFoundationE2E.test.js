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
let directory;

test.before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'market-foundation-e2e-'));
  process.env.TRADING_DB_PATH = path.join(directory, 'test.db');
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
  fs.rmSync(directory, { recursive: true, force: true });
});

function url(route) {
  return `http://127.0.0.1:${server.address().port}${route}`;
}

async function json(route, options = {}) {
  const response = await fetch(url(route), options);
  const payload = await response.json();
  return { response, payload };
}

function post(route, body) {
  return json(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function fixtureManifest(csvText, { symbol = 'TEST', timeframe = '1d', adjustmentPolicy = 'raw' } = {}) {
  return {
    contract: 'MarketDataProvenanceManifest', version: 1,
    sourceName: 'E2E authorized export fixture', homepageUrl: 'https://provider.example/',
    sourceUrl: `https://provider.example/exports/${symbol.toLowerCase()}.csv`, termsUrl: 'https://provider.example/terms',
    retrievedAt: '2025-01-11T02:03:04.000Z', symbol, exchange: 'NASDAQ',
    timezone: 'America/New_York', timeframe, adjustmentPolicy,
    checksum: { algorithm: 'sha256', value: crypto.createHash('sha256').update(csvText).digest('hex') },
    rowCount: csvText.trim().split(/\r?\n/).length - 1,
    localResearchUsePermitted: true, localStoragePermitted: true,
    redistributionPolicy: 'restricted', importWarnings: ['Automated fixture, not external market data.'],
    licenseNotes: 'Exercises provenance plumbing only.'
  };
}

async function importCsv({ csvText, symbol = 'TEST', timeframe, startDate, endDate, name, provenanceManifest = null }) {
  const previewResponse = await post('/api/datasets/preview', {
    providerId: 'csv-import', symbol, timeframe, startDate, endDate,
    timezone: 'America/New_York', session: 'us-equities-core',
    adjustmentStatus: 'raw', csvText, ...(provenanceManifest ? { provenanceManifest } : {})
  });
  assert.equal(previewResponse.response.status, 200, JSON.stringify(previewResponse.payload));
  const preview = previewResponse.payload.data.preview;
  assert.equal(preview.canPersist, true, JSON.stringify(preview.quality));
  const importResponse = await post('/api/datasets/import', { previewId: preview.id, name });
  assert.equal(importResponse.response.status, 201, JSON.stringify(importResponse.payload));
  return { preview, dataset: importResponse.payload.data.dataset };
}

async function waitForExperiment(id) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const current = await json(`/api/experiments/${id}/status`);
    const experiment = current.payload.data.experiment;
    if (['completed', 'failed', 'cancelled'].includes(experiment.state)) return { experiment, payload: current.payload };
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Experiment ${id} did not finish`);
}

test('daily/minute ingestion, explicit research, mutation diagnostics, and immutable reproduction work end to end', async () => {
  const dailyCsv = dailyCsvFixture();
  const daily = await importCsv({
    csvText: dailyCsv, timeframe: '1d', provenanceManifest: fixtureManifest(dailyCsv),
    startDate: '2025-01-06', endDate: '2025-01-10', name: 'E2E daily CSV with manifest'
  });
  assert.equal(daily.preview.quality.coverage.expectedBars, 4);
  assert.equal(daily.preview.quality.coverage.observedBars, 4);
  assert.equal(daily.preview.quality.coverage.missingBars, 0);
  assert.equal(daily.preview.quality.coverage.closedMarketPeriods.some(item => item.date === '2025-01-09'), true);
  assert.equal(daily.dataset.sourceBadge, 'CSV import');
  assert.equal(daily.dataset.currentSnapshot.hash.length, 64);
  assert.equal(daily.dataset.providerMetadata.provenanceManifest.sourceName, 'E2E authorized export fixture');

  const minute = await importCsv({
    csvText: minuteCsvFixture(), timeframe: '1m',
    startDate: '2025-03-10', endDate: '2025-03-10', name: 'E2E minute CSV'
  });
  assert.equal(minute.preview.quality.coverage.expectedBars, 390);
  assert.equal(minute.preview.quality.coverage.observedBars, 390);
  assert.equal(minute.preview.quality.coverage.missingBars, 0);
  assert.equal(minute.dataset.timeframe, '1m');

  const listed = await json('/api/datasets?providerKind=csv');
  assert.equal(listed.payload.data.datasets.some(item => item.id === daily.dataset.id), true);
  assert.equal(listed.payload.data.datasets.some(item => item.id === minute.dataset.id), true);
  const quality = await json(`/api/datasets/${daily.dataset.id}/quality`);
  assert.equal(quality.payload.data.quality.report.valid, true);
  const snapshots = await json(`/api/datasets/${daily.dataset.id}/snapshots`);
  assert.equal(snapshots.payload.data.snapshots[0].snapshot.id, daily.dataset.currentSnapshot.id);

  const runResponse = await post('/api/strategies/sma-crossover/versions/1/backtests', {
    marketDataSnapshotId: daily.dataset.currentSnapshot.id,
    startingCash: 10000,
    parameters: { fastPeriod: 2, slowPeriod: 3 }
  });
  assert.equal(runResponse.response.status, 201, JSON.stringify(runResponse.payload));
  const run = runResponse.payload.data.run;
  assert.equal(run.state, 'completed');
  assert.equal(run.data.datasetId, daily.dataset.id);
  assert.equal(run.data.snapshot.hash, daily.dataset.currentSnapshot.hash);
  assert.equal(run.report.marketData.dataset.providerKind, 'csv');

  const experimentInput = {
    type: 'parameter-sweep', strategyId: 'sma-crossover', strategyVersion: 1,
    marketDataSnapshotId: daily.dataset.currentSnapshot.id, startingCash: 10000,
    searchSpace: { fastPeriod: [2], slowPeriod: [3, 4] }, objective: 'total-return',
    executionProfiles: { selection: 'baseline', stress: 'conservative' }
  };
  const preview = await post('/api/experiments/preview', experimentInput);
  assert.equal(preview.payload.data.workload.candidateCount, 2);
  const created = await post('/api/experiments', experimentInput);
  assert.equal(created.response.status, 202);
  const terminal = await waitForExperiment(created.payload.data.experiment.id);
  assert.equal(terminal.experiment.state, 'completed');
  assert.equal(Object.hasOwn(terminal.experiment, 'result'), false);
  assert.equal(JSON.stringify(terminal.payload).length < 2500, true);
  const result = (await json(`/api/experiments/${terminal.experiment.id}`)).payload.data.experiment;
  assert.equal(result.spec.marketData.snapshotId, daily.dataset.currentSnapshot.id);
  assert.equal(result.spec.marketData.dataset.providerKind, 'csv');
  assert.equal(result.result.warnings.every(item => item.scope && item.scope.type !== 'individual-candidate'), true);
  const evaluationPage = await json(`/api/experiments/${terminal.experiment.id}/evaluations?page=1&limit=2`);
  assert.equal(evaluationPage.payload.data.page.items.length, 2);
  assert.equal(evaluationPage.payload.data.page.items.every(item => !Object.hasOwn(item, 'histories') && !Object.hasOwn(item, 'fills')), true);

  const refreshedCsv = dailyCsvFixture({ startPrice: 200 });
  const refreshPreview = await post(`/api/datasets/${daily.dataset.id}/refresh/preview`, {
    startDate: '2025-01-06', endDate: '2025-01-10', adjustmentStatus: 'raw',
    csvText: refreshedCsv, provenanceManifest: fixtureManifest(refreshedCsv)
  });
  assert.equal(refreshPreview.payload.data.preview.canPersist, true);
  const refreshed = await post(`/api/datasets/${daily.dataset.id}/refresh`, { previewId: refreshPreview.payload.data.preview.id });
  assert.equal(refreshed.response.status, 201);
  assert.equal(refreshed.payload.data.dataset.revisionCount, 2);
  assert.equal(refreshed.payload.data.dataset.providerMetadata.provenanceManifest.checksum.value, crypto.createHash('sha256').update(refreshedCsv).digest('hex'));
  assert.notEqual(refreshed.payload.data.dataset.currentSnapshot.hash, daily.dataset.currentSnapshot.hash);
  const verification = await post(`/api/datasets/${daily.dataset.id}/snapshots/${daily.dataset.currentSnapshot.id}/verify`, {});
  assert.equal(verification.payload.data.verification.matches, true);
  assert.equal(verification.payload.data.verification.counts.changed, 0);
  assert.equal(verification.payload.data.verification.comparedWithAssociatedRevision, true);
  assert.equal(verification.payload.data.verification.isCurrentRevision, false);

  const reproducedRun = await post(`/api/backtests/${run.id}/reproduce`, {});
  assert.equal(reproducedRun.payload.data.run.state, 'completed');
  assert.equal(reproducedRun.payload.data.run.data.snapshot.hash, run.data.snapshot.hash);
  assert.deepEqual(reproducedRun.payload.data.run.metrics, run.metrics);
  assert.deepEqual(reproducedRun.payload.data.run.report.fills, run.report.fills);

  const reproducedExperiment = await post(`/api/experiments/${result.id}/reproduce`, {});
  const reproducedTerminal = await waitForExperiment(reproducedExperiment.payload.data.experiment.id);
  assert.equal(reproducedTerminal.experiment.state, 'completed');
  const reproducedResult = (await json(`/api/experiments/${reproducedTerminal.experiment.id}`)).payload.data.experiment;
  assert.equal(reproducedResult.spec.marketData.hash, result.spec.marketData.hash);
  assert.deepEqual(reproducedResult.result.leaderboard, result.result.leaderboard);

  const invalid = await post('/api/datasets/preview', {
    providerId: 'csv-import', symbol: 'TEST', timeframe: '1m',
    startDate: '2025-03-10', endDate: '2025-03-10', adjustmentStatus: 'raw',
    timezone: 'America/New_York', session: 'us-equities-core', csvText: invalidCsvFixture()
  });
  assert.equal(invalid.payload.data.preview.canPersist, false);
  assert.equal(invalid.payload.data.preview.id, null);
  const codes = invalid.payload.data.preview.quality.errors.map(item => item.code);
  assert.equal(codes.includes('CONFLICTING_BAR_IDENTITY'), true);
  assert.equal(codes.includes('NON_MONOTONIC_TIMESTAMPS'), true);
  assert.equal(codes.includes('UNEXPECTED_SESSION_TIMESTAMPS'), true);
});
