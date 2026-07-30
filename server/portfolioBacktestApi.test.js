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

test.before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-portfolio-backtest-api-'));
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

function url(route) {
  return `http://127.0.0.1:${server.address().port}${route}`;
}

function requestBody() {
  return {
    name: 'Model-driven sector rotation example',
    symbols: ['AAPL', 'NVDA', 'TSLA', 'MSFT', 'MU'],
    startDate: '2025-06-02',
    endDate: '2025-07-10',
    timeframe: '1d',
    startingCash: 10000,
    strategy: {
      type: 'scheduled-target-weights',
      initialWeights: { AAPL: 0.25, NVDA: 0.25, TSLA: 0.25, MSFT: 0.25 },
      decisions: [
        {
          signalDate: '2025-06-20',
          reason: 'Reduce software exposure',
          targetWeights: { AAPL: 0.25, NVDA: 0.25, TSLA: 0.25, MU: 0.25 }
        },
        {
          signalDate: '2025-06-30',
          reason: 'Hardware is overheated; hold dry powder',
          targetWeights: { AAPL: 0.25, TSLA: 0.25, CASH: 0.5 }
        }
      ]
    },
    constraints: {
      maxPositions: 5,
      maxPositionWeight: 0.5,
      minCashWeight: 0
    },
    executionProfile: 'baseline'
  };
}

test('portfolio API runs, persists, lists, reports, and exactly reproduces a rotation strategy', async () => {
  const createResponse = await fetch(url('/api/portfolio-backtests'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody())
  });
  const createdPayload = await createResponse.json();
  assert.equal(createResponse.status, 201, JSON.stringify(createdPayload));
  const created = createdPayload.data.run;
  assert.equal(created.state, 'completed', JSON.stringify(created.failure));
  assert.deepEqual(created.universe, ['AAPL', 'MSFT', 'MU', 'NVDA', 'TSLA']);
  assert.equal(created.marketData.assets.length, 5);
  assert.match(created.marketData.manifestHash, /^[a-f0-9]{64}$/);
  assert.equal(created.report.marketData.exactlyReproducible, true);
  assert.equal(created.report.decisions.length, 2);
  assert.ok(created.report.fills.some(fill => fill.symbol === 'MSFT' && fill.side === 'sell'));
  assert.ok(created.report.fills.some(fill => fill.symbol === 'MU' && fill.side === 'buy'));
  assert.ok(created.report.ending.weights.CASH > 0.45);
  assert.match(created.report.markdown, /## Allocation decisions/);

  const list = await (await fetch(url('/api/portfolio-backtests?limit=5'))).json();
  assert.ok(list.data.runs.some(run => run.id === created.id));
  assert.equal(Object.hasOwn(list.data.runs[0], 'report'), false);

  const retrieved = await (await fetch(url(`/api/portfolio-backtests/${created.id}`))).json();
  assert.equal(retrieved.data.run.id, created.id);
  const report = await (await fetch(url(`/api/portfolio-backtests/${created.id}/report`))).json();
  assert.equal(report.data.report.runId, created.id);

  const reproduceResponse = await fetch(url(`/api/portfolio-backtests/${created.id}/reproduce`), { method: 'POST' });
  const reproducedPayload = await reproduceResponse.json();
  assert.equal(reproduceResponse.status, 201, JSON.stringify(reproducedPayload));
  const reproduced = reproducedPayload.data.run;
  assert.equal(reproduced.state, 'completed');
  assert.equal(reproduced.reproducedFrom, created.id);
  assert.equal(reproduced.report.reproductionOf, created.id);
  assert.deepEqual(reproduced.report.metrics, created.report.metrics);
  assert.deepEqual(reproduced.report.fills, created.report.fills);
  assert.deepEqual(reproduced.report.histories, created.report.histories);
});

test('portfolio API rejects targets outside the selected universe before creating a run', async () => {
  const input = requestBody();
  input.strategy.decisions[0].targetWeights.AMD = 0.25;
  const response = await fetch(url('/api/portfolio-backtests'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
  const payload = await response.json();
  assert.equal(response.status, 400);
  assert.equal(payload.error.code, 'UNKNOWN_PORTFOLIO_SYMBOL');
});
