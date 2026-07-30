'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sessionsBetween } = require('./marketSessionCalendar');

let api;
let server;
let closeDatabase;
let initialize;
let temporaryDirectory;
let getResearchUniverseService;
const providerCalls = [];
const testCredential = 'universe-panel-api-test-key';

const universeDefinition = {
  id: 'api-panel-fixture-v1',
  name: 'API panel fixture',
  description: 'Five-category real-provider fixture used to exercise universe and panel HTTP contracts.',
  timeframe: '1d',
  provider: {
    id: 'tiingo-eod',
    kind: 'real-provider',
    adjustmentStatus: 'provider-adjusted'
  },
  requestedRange: {
    startDate: '2025-01-02',
    endDate: '2025-02-21'
  },
  members: [
    { symbol: 'APIA', name: 'API asset A', category: 'us-equity' },
    { symbol: 'APIB', name: 'API asset B', category: 'international-equity' },
    { symbol: 'APIC', name: 'API asset C', category: 'government-bonds' },
    { symbol: 'APID', name: 'API asset D', category: 'credit-bonds' },
    { symbol: 'APIE', name: 'API asset E', category: 'real-assets' }
  ],
  supportSeries: []
};

function weekdays(startDate, endDate, seed) {
  const rows = [];
  let offset = 0;
  for (const session of sessionsBetween(startDate, endDate)) {
    if (session.isOpen) {
      const close = 80 + seed * 7 + offset * (0.18 + seed * 0.01) + Math.sin(offset / 3);
      rows.push({
        date: `${session.date}T00:00:00.000Z`,
        open: close - 0.25,
        high: close + 0.75,
        low: close - 0.8,
        close,
        volume: 900_000 + seed * 10_000 + offset,
        adjOpen: close - 0.25,
        adjHigh: close + 0.75,
        adjLow: close - 0.8,
        adjClose: close,
        adjVolume: 900_000 + seed * 10_000 + offset,
        splitFactor: 1,
        divCash: 0
      });
      offset += 1;
    }
  }
  return rows;
}

function mockedTiingoResponse(rows) {
  return {
    ok: true,
    status: 200,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? 'application/json' : null;
      }
    },
    text: async () => JSON.stringify(rows)
  };
}

test.before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-universe-panel-api-'));
  process.env.TRADING_DB_PATH = path.join(temporaryDirectory, 'test.db');
  process.env.TIINGO_API_KEY = '';
  process.env.TIINGO_SCHEDULER_ENABLED = 'false';
  ({
    app: api,
    closeDatabase,
    initDB: initialize,
    getResearchUniverseService
  } = require('./index'));
  await initialize({
    silent: true,
    tiingoApiKey: () => testCredential,
    tiingoNow: () => new Date('2026-07-29T12:00:00.000Z'),
    tiingoFetchImpl: async (rawUrl, options) => {
      const parsed = new URL(rawUrl);
      const symbol = decodeURIComponent(parsed.pathname.split('/').at(-2)).toUpperCase();
      providerCalls.push({ symbol, url: rawUrl, options });
      const seed = universeDefinition.members.findIndex(member => member.symbol === symbol) + 1;
      return mockedTiingoResponse(weekdays(
        parsed.searchParams.get('startDate'),
        parsed.searchParams.get('endDate'),
        Math.max(1, seed)
      ));
    }
  });
  getResearchUniverseService().registerDefinition(universeDefinition);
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

function url(route) {
  return `http://127.0.0.1:${server.address().port}${route}`;
}

async function json(route, options = {}) {
  const response = await fetch(url(route), {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  return { response, payload: await response.json() };
}

async function waitForExperiment(id) {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const { payload } = await json(`/api/experiments/${id}/status`);
    const experiment = payload.data.experiment;
    if (['completed', 'failed', 'cancelled'].includes(experiment.state)) return experiment;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Experiment ${id} did not finish`);
}

function panelInput(universeSnapshotId, overrides = {}) {
  return {
    type: 'panel-walk-forward',
    strategyId: 'sma-crossover',
    strategyVersion: 1,
    universeSnapshotId,
    hypothesis: 'A single crossover setting can generalize across all five asset categories.',
    decisionRule: 'Proceed only when locked evidence is broad and risk remains visible.',
    startingCash: 10_000,
    searchSpace: {
      fastPeriod: [2],
      slowPeriod: [4]
    },
    validation: {
      mode: 'rolling',
      trainingBars: 5,
      validationBars: 3,
      stepBars: 3,
      lockedTestBars: 4
    },
    executionProfiles: {
      selection: 'baseline',
      stress: 'baseline'
    },
    ...overrides
  };
}

test('universe HTTP flow persists a reviewed plan, enforces both safety flags, acquires by ID, and verifies the snapshot', async () => {
  const catalog = await json('/api/research-universes');
  assert.equal(catalog.response.status, 200);
  assert.equal(catalog.payload.contract, 'ResearchUniverseCatalogResponse');
  assert.ok(catalog.payload.data.definitions.some(item => item.id === universeDefinition.id));

  const planned = await json(`/api/research-universes/${universeDefinition.id}/acquisition-plan`, {
    method: 'POST',
    body: JSON.stringify({
      startDate: universeDefinition.requestedRange.startDate,
      endDate: universeDefinition.requestedRange.endDate,
      cacheMode: 'cache-first',
      includeSupport: false
    })
  });
  assert.equal(planned.response.status, 201);
  assert.equal(planned.payload.contract, 'UniverseAcquisitionPlanResponse');
  const plan = planned.payload.data.plan;
  assert.equal(plan.contract, 'UniverseAcquisitionPlan');
  assert.equal(plan.definition.id, universeDefinition.id);
  assert.equal(plan.series.length, 5);
  assert.equal(plan.summary.canAcquire, true);
  assert.equal(plan.summary.projectedUpstreamRequests, 5);

  const persisted = await json(`/api/universe-acquisitions/${plan.id}`);
  assert.equal(persisted.response.status, 200);
  assert.equal(persisted.payload.data.acquisition.id, plan.id);
  assert.equal(persisted.payload.data.acquisition.state, 'planned');

  const missingConfirmation = await json(`/api/universe-acquisitions/${plan.id}/run`, {
    method: 'POST',
    body: JSON.stringify({ allowNetwork: true })
  });
  assert.equal(missingConfirmation.response.status, 403);
  assert.equal(missingConfirmation.payload.error.code, 'UNIVERSE_ACQUISITION_NOT_AUTHORIZED');

  const missingNetworkOptIn = await json(`/api/universe-acquisitions/${plan.id}/run`, {
    method: 'POST',
    body: JSON.stringify({ confirmed: true })
  });
  assert.equal(missingNetworkOptIn.response.status, 403);
  assert.equal(missingNetworkOptIn.payload.error.code, 'UNIVERSE_ACQUISITION_NOT_AUTHORIZED');
  assert.equal(providerCalls.length, 0);

  const acquired = await json(`/api/universe-acquisitions/${plan.id}/run`, {
    method: 'POST',
    body: JSON.stringify({ confirmed: true, allowNetwork: true })
  });
  assert.equal(acquired.response.status, 201, JSON.stringify(acquired.payload));
  assert.equal(acquired.payload.contract, 'UniverseAcquisitionResponse');
  assert.equal(acquired.payload.data.acquisition.state, 'completed');
  assert.equal(acquired.payload.data.acquisition.snapshot.members.length, 5);
  assert.equal(providerCalls.length, 5);
  assert.equal(providerCalls.every(call => call.options.headers.Authorization === `Token ${testCredential}`), true);
  assert.equal(JSON.stringify(acquired.payload).includes(testCredential), false);

  const snapshotId = acquired.payload.data.acquisition.snapshot.id;
  const snapshot = await json(`/api/universe-snapshots/${snapshotId}`);
  assert.equal(snapshot.response.status, 200);
  assert.equal(snapshot.payload.contract, 'UniverseSnapshotResponse');
  assert.equal(snapshot.payload.data.snapshot.contract, 'UniverseSnapshot');
  assert.equal(snapshot.payload.data.snapshot.id, snapshotId);
  assert.equal(snapshot.payload.data.snapshot.members.length, 5);

  const verification = await json(`/api/universe-snapshots/${snapshotId}/verify`, {
    method: 'POST',
    body: '{}'
  });
  assert.equal(verification.response.status, 200);
  assert.equal(verification.payload.contract, 'UniverseSnapshotVerificationResponse');
  assert.equal(verification.payload.data.verification.contract, 'UniverseSnapshotVerification');
  assert.equal(verification.payload.data.verification.matches, true);
  assert.deepEqual(verification.payload.data.verification.counts, {
    verified: 5,
    failed: 0,
    total: 5
  });

  const repeated = await json(`/api/universe-acquisitions/${plan.id}/run`, {
    method: 'POST',
    body: JSON.stringify({ confirmed: true, allowNetwork: true })
  });
  assert.equal(repeated.response.status, 201);
  assert.equal(repeated.payload.data.acquisition.snapshot.id, snapshotId);
  assert.equal(providerCalls.length, 5);
});

test('panel preview, create, status, and report routes retain preregistration and human report contracts', async () => {
  const catalog = await json('/api/research-universes');
  const snapshot = catalog.payload.data.snapshots.find(item => item.definition.id === universeDefinition.id);
  assert.ok(snapshot);

  const preview = await json('/api/experiments/preview', {
    method: 'POST',
    body: JSON.stringify(panelInput(snapshot.id))
  });
  assert.equal(preview.response.status, 200);
  assert.equal(preview.payload.contract, 'ExperimentPreviewResponse');
  assert.equal(preview.payload.data.spec.contract, 'PanelWalkForwardSpec');
  assert.equal(preview.payload.data.spec.type, 'panel-walk-forward');
  assert.equal(preview.payload.data.spec.universe.snapshotId, snapshot.id);
  assert.equal(preview.payload.data.spec.workload.memberCount, 5);
  assert.equal(preview.payload.data.spec.workload.categoryCount, 5);
  assert.equal(preview.payload.data.workload.contract, 'PanelExperimentWorkloadPreview');
  assert.equal(preview.payload.data.workload.lockedTest.barCount, 4);
  assert.match(preview.payload.data.spec.hypothesis, /generalize across all five/);
  assert.match(preview.payload.data.spec.decisionRule, /locked evidence/);

  const created = await json('/api/experiments', {
    method: 'POST',
    body: JSON.stringify(panelInput(snapshot.id, {
      expectedSpecHash: preview.payload.data.spec.hash
    }))
  });
  assert.equal(created.response.status, 202);
  assert.equal(created.payload.contract, 'ExperimentResponse');
  assert.equal(created.payload.data.experiment.spec.type, 'panel-walk-forward');
  assert.equal(created.payload.data.experiment.spec.universe.snapshotId, snapshot.id);
  assert.equal(created.payload.data.experiment.specHash, preview.payload.data.spec.hash);

  const terminal = await waitForExperiment(created.payload.data.experiment.id);
  assert.equal(terminal.state, 'completed', JSON.stringify(terminal.failure || null));
  assert.equal(terminal.summary.type, 'panel-walk-forward');
  assert.equal(terminal.summary.contract, 'TradingLabPanelExperimentSummary');

  const reportResponse = await json(`/api/experiments/${terminal.id}/report`);
  assert.equal(reportResponse.response.status, 200);
  assert.equal(reportResponse.payload.contract, 'ExperimentReportResponse');
  const report = reportResponse.payload.data.report;
  assert.equal(report.contract, 'PanelExperimentReport');
  assert.equal(report.version, 1);
  assert.equal(report.experimentId, terminal.id);
  assert.equal(report.spec.hash, preview.payload.data.spec.hash);
  assert.equal(report.spec.hypothesis, preview.payload.data.spec.hypothesis);
  assert.equal(report.spec.decisionRule, preview.payload.data.spec.decisionRule);
  assert.equal(typeof report.markdown, 'string');
  assert.equal(typeof report.html, 'string');
  assert.match(report.markdown, /Cross-asset panel study/i);
  assert.match(report.html, /<!doctype html>/i);
});
