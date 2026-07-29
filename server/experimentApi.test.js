'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

let api;
let server;
let closeDatabase;
let initialize;
let temporaryDirectory;
let marketDataSnapshotId;

test.before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-experiment-api-'));
  process.env.TRADING_DB_PATH = path.join(temporaryDirectory, 'test.db');
  process.env.TIINGO_API_KEY = '';
  process.env.TIINGO_SCHEDULER_ENABLED = 'false';
  let getBacktestService;
  ({ app: api, closeDatabase, initDB: initialize, getBacktestService } = require('./index'));
  await initialize({ silent: true });
  marketDataSnapshotId = getBacktestService().resolveMarketDataSnapshot({
    symbol: 'AAPL', timeframe: '1d', startDate: '2025-01-01', endDate: '2025-12-31', startingCash: 10000
  }).id;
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

async function json(route, options) {
  const response = await fetch(url(route), options);
  return { response, payload: await response.json() };
}

async function waitFor(id) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const { payload } = await json(`/api/experiments/${id}/status`);
    const experiment = payload.data.experiment;
    if (['completed', 'failed', 'cancelled'].includes(experiment.state)) return experiment;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Experiment ${id} did not finish`);
}

function input(overrides = {}) {
  return {
    type: 'parameter-sweep',
    strategyId: 'sma-crossover', strategyVersion: 1,
    marketDataSnapshotId,
    startingCash: 10000,
    searchSpace: { fastPeriod: [5, 10], slowPeriod: [20, 30] },
    objective: 'total-return',
    executionProfiles: { selection: 'baseline', stress: 'conservative' },
    ...overrides
  };
}

test('capability and experiment APIs share durable services from preview through exact evaluation reproduction', async () => {
  const capabilities = await json('/api/strategy-language/capabilities');
  assert.equal(capabilities.response.status, 200);
  assert.equal(capabilities.payload.data.capabilities.builtins.length, 16);

  const preview = await json('/api/experiments/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input())
  });
  assert.equal(preview.response.status, 200);
  assert.equal(preview.payload.data.workload.candidateCount, 4);
  assert.equal(preview.payload.data.workload.totalEvaluations, 5);

  const createdResponse = await json('/api/experiments', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input({ expectedSpecHash: preview.payload.data.spec.hash }))
  });
  assert.equal(createdResponse.response.status, 202);
  const created = createdResponse.payload.data.experiment;
  const completed = await waitFor(created.id);
  assert.equal(completed.state, 'completed');
  assert.equal(completed.progress.completedEvaluations, 5);
  assert.equal(Object.hasOwn(completed, 'result'), false);
  assert.equal(JSON.stringify(completed).length < 2000, true);

  const resultResponse = await json(`/api/experiments/${created.id}`);
  const result = resultResponse.payload.data.experiment;
  assert.equal(result.result.leaderboard.length, 4);

  const rejectedFullTransfer = await json(`/api/experiments/${created.id}?evaluations=full`);
  assert.equal(rejectedFullTransfer.response.status, 400);
  assert.equal(rejectedFullTransfer.payload.error.code, 'EXPERIMENT_EVALUATIONS_MUST_BE_PAGINATED');
  const summaries = await json(`/api/experiments/${created.id}/evaluations?page=1&limit=2`);
  assert.equal(summaries.payload.data.page.items.length, 2);
  assert.equal(summaries.payload.data.page.total, 5);
  assert.equal(summaries.payload.data.page.items.every(item => !Object.hasOwn(item, 'fills') && !Object.hasOwn(item, 'histories')), true);
  assert.equal(JSON.stringify(summaries.payload).length < 20000, true);
  const evaluation = await json(`/api/experiments/${created.id}/evaluations/eval_00001`);
  assert.equal(evaluation.payload.data.evaluation.sequence, 1);
  assert.equal(evaluation.payload.data.evaluation.evidenceRetention, 'compact');
  assert.equal(evaluation.payload.data.evaluation.histories, undefined);
  const reproducedEvaluation = await json(`/api/experiments/${created.id}/evaluations/eval_00001/reproduce`, { method: 'POST' });
  assert.equal(reproducedEvaluation.response.status, 201);
  assert.deepEqual(reproducedEvaluation.payload.data.run.metrics, evaluation.payload.data.evaluation.metrics);
  assert.equal(reproducedEvaluation.payload.data.run.data.snapshot.hash, evaluation.payload.data.evaluation.data.rangeHash);

  const report = await json(`/api/experiments/${created.id}/report`);
  assert.equal(report.payload.data.report.contract, 'ExperimentReport');
  assert.equal(report.payload.data.report.spec.marketData.hash, result.spec.marketData.hash);
  assert.match(report.payload.data.report.markdown, /Candidates: 4/);

  const snapshot = await json(`/api/market-data-snapshots/${result.spec.marketData.snapshotId}`);
  assert.equal(snapshot.payload.data.snapshot.hash, result.spec.marketData.hash);
  assert.equal(Object.hasOwn(snapshot.payload.data.snapshot, 'bars'), false);
  const verification = await json(`/api/market-data-snapshots/${result.spec.marketData.snapshotId}/verify`, { method: 'POST' });
  assert.equal(verification.payload.data.verification.matches, true);

  const reproducedResponse = await json(`/api/experiments/${created.id}/reproduce`, { method: 'POST' });
  assert.equal(reproducedResponse.response.status, 202);
  const reproduced = await waitFor(reproducedResponse.payload.data.experiment.id);
  assert.equal(reproduced.reproductionOf, created.id);
  const reproducedResult = (await json(`/api/experiments/${reproduced.id}`)).payload.data.experiment;
  assert.deepEqual(reproducedResult.result.leaderboard, result.result.leaderboard);
  const comparison = await json('/api/experiments/compare', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ experimentIds: [created.id, reproduced.id] })
  });
  assert.equal(comparison.payload.data.comparison.experiments.length, 2);
});

test('experiment launch rejects inputs that changed after preview', async () => {
  const preview = await json('/api/experiments/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input())
  });
  assert.equal(preview.response.status, 200);

  const changed = await json('/api/experiments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input({
      expectedSpecHash: preview.payload.data.spec.hash,
      executionProfiles: { selection: 'conservative', stress: 'conservative' }
    }))
  });
  assert.equal(changed.response.status, 409);
  assert.equal(changed.payload.error.code, 'EXPERIMENT_PREVIEW_MISMATCH');
  assert.equal(changed.payload.error.details.expectedSpecHash, preview.payload.data.spec.hash);
  assert.notEqual(changed.payload.error.details.actualSpecHash, preview.payload.data.spec.hash);
});

test('experiment APIs return stable validation errors and support cancellation', async () => {
  const invalid = await json('/api/experiments/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input({ searchSpace: { fastPeriod: [1], slowPeriod: [2] } }))
  });
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.payload.error.code, 'INVALID_PARAMETER_GRID');

  const values = Array.from({ length: 10 }, (_, index) => index + 2);
  const slow = Array.from({ length: 10 }, (_, index) => index + 20);
  const created = await json('/api/experiments', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input({ searchSpace: { fastPeriod: values, slowPeriod: slow } }))
  });
  const cancellation = await json(`/api/experiments/${created.payload.data.experiment.id}/cancel`, { method: 'POST' });
  assert.ok(['cancelled', 'cancelling'].includes(cancellation.payload.data.experiment.state));
  const terminal = await waitFor(created.payload.data.experiment.id);
  assert.equal(terminal.state, 'cancelled');
  const list = await json('/api/experiments?limit=10');
  assert.ok(list.payload.data.experiments.some(item => item.id === terminal.id));
});
