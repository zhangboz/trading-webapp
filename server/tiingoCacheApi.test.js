'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let api;
let server;
let closeDatabase;
let initialize;
let directory;
let networkRevision = 0;
const calls = [];
const testKey = 'api-test-key-never-return';
let currentAdjustedDataset;

function weekdays(startDate, endDate) {
  const rows = [];
  const cursor = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  for (; cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    if ([0, 6].includes(cursor.getUTCDay()) || cursor.toISOString().slice(0, 10) === '2025-01-09') continue;
    const date = cursor.toISOString().slice(0, 10);
    const changed = networkRevision > 1 && date === '2025-01-08' ? 5 : 0;
    rows.push({
      date: `${date}T00:00:00.000Z`,
      open: 100 + changed, high: 102 + changed, low: 99 + changed, close: 101 + changed, volume: 1_000_000,
      adjOpen: 50 + changed, adjHigh: 51 + changed, adjLow: 49.5 + changed, adjClose: 50.5 + changed, adjVolume: 2_000_000,
      splitFactor: 1, divCash: 0
    });
  }
  return rows;
}

function mockedResponse(rows) {
  return {
    ok: true,
    status: 200,
    headers: { get: name => String(name).toLowerCase() === 'content-type' ? 'application/json' : null },
    text: async () => JSON.stringify(rows)
  };
}

test.before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-tiingo-cache-api-'));
  process.env.TRADING_DB_PATH = path.join(directory, 'test.db');
  process.env.TIINGO_API_KEY = '';
  process.env.TIINGO_SCHEDULER_ENABLED = 'false';
  ({ app: api, closeDatabase, initDB: initialize } = require('./index'));
  await initialize({
    silent: true,
    tiingoApiKey: () => testKey,
    tiingoNow: () => new Date('2026-07-20T23:00:00.000Z'),
    tiingoFetchImpl: async (url, options) => {
      calls.push({ url, options });
      networkRevision += 1;
      const parsed = new URL(url);
      return mockedResponse(weekdays(parsed.searchParams.get('startDate'), parsed.searchParams.get('endDate')));
    }
  });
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

function url(route) { return `http://127.0.0.1:${server.address().port}${route}`; }

async function requestJson(route, options = {}) {
  const response = await fetch(url(route), {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json() };
}

async function waitForExperiment(id) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const current = await requestJson(`/api/experiments/${id}/status`);
    if (['completed', 'failed', 'cancelled'].includes(current.body.data.experiment.state)) return current.body.data.experiment;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Experiment ${id} did not finish`);
}

const syncBody = {
  symbol: 'SPY', startDate: '2025-01-06', endDate: '2025-01-10',
  adjustmentStatus: 'provider-adjusted', cacheMode: 'cache-first'
};

test('Tiingo API estimates, caches, reuses raw/adjusted fields, and creates immutable refresh revisions', async () => {
  const estimate = await requestJson('/api/tiingo/estimate', { method: 'POST', body: JSON.stringify(syncBody) });
  assert.equal(estimate.status, 200);
  assert.equal(estimate.body.data.estimate.estimatedUpstreamRequests, 1);

  const first = await requestJson('/api/tiingo/sync', { method: 'POST', body: JSON.stringify(syncBody) });
  assert.equal(first.status, 201);
  const adjustedDataset = first.body.data.dataset;
  const originalSnapshotId = adjustedDataset.currentSnapshot.id;
  assert.equal(adjustedDataset.revisionCount, 1);
  assert.equal(calls.length, 1);

  const repeat = await requestJson('/api/tiingo/sync', { method: 'POST', body: JSON.stringify(syncBody) });
  assert.equal(repeat.status, 201);
  assert.equal(repeat.body.data.estimate.estimatedUpstreamRequests, 0);
  assert.equal(repeat.body.data.dataset.revisionCount, 1);
  assert.equal(calls.length, 1);

  const raw = await requestJson('/api/tiingo/sync', {
    method: 'POST', body: JSON.stringify({ ...syncBody, adjustmentStatus: 'raw' })
  });
  assert.equal(raw.status, 201);
  assert.equal(raw.body.data.estimate.estimatedUpstreamRequests, 0);
  assert.equal(raw.body.data.dataset.adjustmentStatus, 'raw');
  assert.equal(calls.length, 1);

  const refreshed = await requestJson('/api/tiingo/force-revalidate', { method: 'POST', body: JSON.stringify(syncBody) });
  assert.equal(refreshed.status, 201);
  assert.equal(calls.length, 2);
  assert.equal(refreshed.body.data.dataset.id, adjustedDataset.id);
  assert.equal(refreshed.body.data.dataset.revisionCount, 2);
  assert.equal(refreshed.body.data.revisionEvidence.contentChanged, true);
  assert.equal(refreshed.body.data.revisionEvidence.cacheChanges.changed, 1);
  assert.notEqual(refreshed.body.data.dataset.currentSnapshot.id, originalSnapshotId);
  currentAdjustedDataset = refreshed.body.data.dataset;

  const oldSnapshot = await requestJson(`/api/datasets/${adjustedDataset.id}/snapshots/${originalSnapshotId}/verify`, { method: 'POST', body: '{}' });
  assert.equal(oldSnapshot.status, 200);
  assert.equal(oldSnapshot.body.data.verification.comparedWithSameRevision, false);
  assert.equal(oldSnapshot.body.data.verification.comparedWithAssociatedRevision, true);
  assert.equal(oldSnapshot.body.data.verification.matches, true);
  assert.equal(oldSnapshot.body.data.verification.counts.changed, 0);

  const cacheVerification = await requestJson('/api/tiingo/cache/verify', { method: 'POST', body: JSON.stringify({ symbol: 'SPY' }) });
  assert.equal(cacheVerification.status, 200);
  assert.equal(cacheVerification.body.data.verification.valid, true);
});

test('multiple backtests, experiments, and reproductions use immutable snapshots without incrementing the Tiingo ledger', async () => {
  const before = await requestJson('/api/tiingo/acquisition-report');
  const upstreamBefore = before.body.data.report.ledger.reduce((sum, item) => sum + item.upstreamRequestCount, 0);
  const backtestInput = {
    marketDataSnapshotId: currentAdjustedDataset.currentSnapshot.id,
    startingCash: 10000,
    parameters: { fastPeriod: 2, slowPeriod: 3 }
  };
  const firstRun = await requestJson('/api/strategies/sma-crossover/versions/1/backtests', { method: 'POST', body: JSON.stringify(backtestInput) });
  const secondRun = await requestJson('/api/strategies/sma-crossover/versions/1/backtests', { method: 'POST', body: JSON.stringify(backtestInput) });
  assert.equal(firstRun.status, 201);
  assert.equal(secondRun.status, 201);
  assert.equal(firstRun.body.data.run.report.marketData.dataset.providerId, 'tiingo-eod');
  assert.equal(firstRun.body.data.run.report.marketData.dataset.providerMetadata.cache.upstreamRequestCount, 1);

  const reproducedRun = await requestJson(`/api/backtests/${firstRun.body.data.run.id}/reproduce`, { method: 'POST', body: '{}' });
  assert.equal(reproducedRun.status, 201);
  assert.equal(reproducedRun.body.data.run.data.snapshot.id, firstRun.body.data.run.data.snapshot.id);

  const experimentInput = {
    type: 'parameter-sweep', strategyId: 'sma-crossover', strategyVersion: 1,
    marketDataSnapshotId: currentAdjustedDataset.currentSnapshot.id, startingCash: 10000,
    searchSpace: { fastPeriod: [2], slowPeriod: [3] }, objective: 'total-return',
    executionProfiles: { selection: 'baseline', stress: 'conservative' }
  };
  const created = await requestJson('/api/experiments', { method: 'POST', body: JSON.stringify(experimentInput) });
  assert.equal(created.status, 202);
  const terminal = await waitForExperiment(created.body.data.experiment.id);
  assert.equal(terminal.state, 'completed');
  const reproduced = await requestJson(`/api/experiments/${terminal.id}/reproduce`, { method: 'POST', body: '{}' });
  assert.equal(reproduced.status, 202);
  assert.equal((await waitForExperiment(reproduced.body.data.experiment.id)).state, 'completed');

  const after = await requestJson('/api/tiingo/acquisition-report');
  const upstreamAfter = after.body.data.report.ledger.reduce((sum, item) => sum + item.upstreamRequestCount, 0);
  assert.equal(upstreamAfter, upstreamBefore);
  assert.equal(calls.length, 2);
});

test('status and acquisition reports are sanitized and account exactly for cache and network use', async () => {
  const status = await requestJson('/api/tiingo/status');
  assert.equal(status.status, 200);
  assert.equal(status.body.data.status.credentialConfigured, true);
  assert.equal(status.body.data.status.schedulerEnabled, false);
  assert.equal(status.body.data.status.budget.usage.rollingHourRequests.used, 2);

  const report = await requestJson('/api/tiingo/acquisition-report');
  assert.equal(report.status, 200);
  assert.equal(report.body.data.report.containsCredentials, false);
  assert.equal(report.body.data.report.ledger.reduce((sum, item) => sum + item.upstreamRequestCount, 0), 2);
  assert.equal(report.body.data.report.acquisitions.reduce((sum, item) => sum + item.responseBytes, 0) > 0, true);
  const serialized = JSON.stringify({ status: status.body, report: report.body });
  assert.equal(serialized.includes(testKey), false);
  assert.equal(serialized.includes('Authorization'), false);
  assert.equal(calls.every(call => !call.url.includes(testKey)), true);
  assert.equal(calls.every(call => call.options.headers.Authorization === `Token ${testKey}`), true);
});
