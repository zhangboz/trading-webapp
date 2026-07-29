'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EXAMPLES } = require('./strategyExamples');

let api;
let server;
let closeDatabase;
let initialize;
let temporaryDirectory;
let aaplSnapshotId;
let msftSnapshotId;

test.before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-backtest-api-'));
  process.env.TRADING_DB_PATH = path.join(temporaryDirectory, 'test.db');
  process.env.TIINGO_API_KEY = '';
  process.env.TIINGO_SCHEDULER_ENABLED = 'false';
  let getBacktestService;
  ({ app: api, closeDatabase, initDB: initialize, getBacktestService } = require('./index'));
  await initialize({ silent: true });
  const backtests = getBacktestService();
  aaplSnapshotId = backtests.resolveMarketDataSnapshot({
    symbol: 'AAPL', timeframe: '1d', startDate: '2025-01-01', endDate: '2025-12-31', startingCash: 10000
  }).id;
  msftSnapshotId = backtests.resolveMarketDataSnapshot({
    symbol: 'MSFT', timeframe: '1d', startDate: '2025-01-01', endDate: '2025-12-31', startingCash: 10000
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

test('backtest API returns stable structured validation errors', async () => {
  const response = await fetch(url('/api/backtests'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ strategy: 'shorts', symbol: '../bad' })
  });
  const payload = await response.json();
  assert.equal(response.status, 400);
  assert.equal(payload.error.code, 'INVALID_BACKTEST_INPUT');
  assert.equal(typeof payload.error.message, 'string');
  assert.ok(Array.isArray(payload.error.details));
});

test('backtest API creates, retrieves, lists, and reports a completed run', async () => {
  const createResponse = await fetch(url('/api/backtests'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      strategy: { id: 'sma-crossover', version: 1, parameters: { fastPeriod: 10, slowPeriod: 30 } },
      symbol: 'AAPL',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
      timeframe: '1d',
      startingCash: 10000
    })
  });
  const created = await createResponse.json();
  assert.equal(createResponse.status, 201);
  assert.equal(created.contract, 'BacktestRunResponse');
  assert.equal(created.data.run.state, 'completed');
  assert.equal(created.data.run.recordVersion, 3);
  assert.equal(created.data.run.data.snapshot.exactlyReproducible, true);
  assert.match(created.data.run.data.snapshot.hash, /^[a-f0-9]{64}$/);
  assert.equal(typeof created.data.run.metrics.totalReturn, 'number');
  const runId = created.data.run.id;

  const getResponse = await fetch(url(`/api/backtests/${runId}`));
  const retrieved = await getResponse.json();
  assert.equal(retrieved.data.run.id, runId);
  assert.equal(retrieved.data.run.report.fills.length, retrieved.data.run.metrics.fillCount);

  const listResponse = await fetch(url('/api/backtests?limit=5'));
  const listed = await listResponse.json();
  assert.ok(listed.data.runs.some(run => run.id === runId));
  assert.equal(Object.hasOwn(listed.data.runs[0], 'report'), false);

  const reportResponse = await fetch(url(`/api/backtests/${runId}/report`));
  const report = await reportResponse.json();
  assert.equal(report.contract, 'ReportResponse');
  assert.equal(report.data.report.runId, runId);
  assert.match(report.data.report.markdown, /## Fill ledger/);
  assert.ok(report.data.report.assumptions.length >= 4);
  assert.equal(report.data.report.marketData.sources.includes('DEMO'), true);
  assert.equal(report.data.report.sourceSnapshot.contentHash, created.data.run.strategy.contentHash);
  assert.equal(report.data.report.marketData.hash, created.data.run.data.snapshot.hash);
});

test('strategy APIs validate, save immutable versions, list, retrieve, and reject conflicting source', async () => {
  const source = EXAMPLES.find(example => example.id === 'rsi-mean-reversion').source
    .replace('strategy rsi-mean-reversion version 1', 'strategy api-rsi version 1')
    .replace('name "RSI mean reversion"', 'name "API RSI"');
  const validateResponse = await fetch(url('/api/strategies/validate'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source })
  });
  const validation = await validateResponse.json();
  assert.equal(validation.data.compilation.ok, true);
  assert.equal(validation.data.compilation.language, 'trading-dsl');

  const saveResponse = await fetch(url('/api/strategies'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source })
  });
  const saved = await saveResponse.json();
  assert.equal(saveResponse.status, 201);
  assert.equal(saved.data.strategy.id, 'api-rsi');
  assert.equal(saved.data.strategy.contentHash, validation.data.compilation.sourceHash);
  assert.equal(saved.data.strategy.compilationStatus, 'valid');

  const idempotent = await fetch(url('/api/strategies'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source })
  });
  assert.equal(idempotent.status, 200);

  const conflict = await fetch(url('/api/strategies'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: source.replace('API RSI', 'Changed RSI') })
  });
  const conflictPayload = await conflict.json();
  assert.equal(conflict.status, 409);
  assert.equal(conflictPayload.error.code, 'STRATEGY_VERSION_CONFLICT');

  const list = await (await fetch(url('/api/strategies'))).json();
  assert.ok(list.data.strategies.some(strategy => strategy.id === 'api-rsi'));
  assert.ok(list.data.strategies.some(strategy => strategy.id === 'sma-crossover'));

  const version = await (await fetch(url('/api/strategies/api-rsi/versions/1'))).json();
  assert.equal(version.data.strategy.source, source);
  assert.equal(version.data.strategy.astHash, validation.data.compilation.astHash);
  const root = await (await fetch(url('/api/strategies/api-rsi'))).json();
  assert.equal(root.data.strategy.versions[0].version, 1);
});

test('all three required examples run through the saved-version application service', async () => {
  for (const id of ['sma-crossover', 'rsi-mean-reversion', 'price-channel-breakout']) {
    const response = await fetch(url(`/api/strategies/${id}/versions/1/backtests`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        marketDataSnapshotId: aaplSnapshotId, startingCash: 10000, parameters: {}
      })
    });
    const payload = await response.json();
    assert.equal(response.status, 201, `${id}: ${JSON.stringify(payload)}`);
    assert.equal(payload.data.run.state, 'completed', `${id}: ${JSON.stringify(payload.data.run.failure)}`);
    assert.equal(payload.data.run.strategy.id, id);
    assert.equal(typeof payload.data.run.strategy.contentHash, 'string');
  }
});

test('identical saved inputs are deterministic and a run reproduces from its source snapshot', async () => {
  const body = JSON.stringify({
    marketDataSnapshotId: msftSnapshotId,
    startingCash: 15000, parameters: { fastPeriod: 12, slowPeriod: 40 }
  });
  const create = async () => {
    const response = await fetch(url('/api/strategies/sma-crossover/versions/1/backtests'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body
    });
    return (await response.json()).data.run;
  };
  const first = await create();
  const second = await create();
  assert.equal(first.strategy.contentHash, second.strategy.contentHash);
  assert.equal(first.strategy.astHash, second.strategy.astHash);
  assert.deepEqual(second.report.metrics, first.report.metrics);
  assert.deepEqual(second.report.fills, first.report.fills);
  assert.deepEqual(second.report.histories, first.report.histories);

  const reproduceResponse = await fetch(url(`/api/backtests/${first.id}/reproduce`), { method: 'POST' });
  const reproduced = (await reproduceResponse.json()).data.run;
  assert.equal(reproduced.state, 'completed');
  assert.equal(reproduced.report.reproductionOf, first.id);
  assert.equal(reproduced.sourceSnapshot.source, first.sourceSnapshot.source);
  assert.deepEqual(reproduced.report.metrics, first.report.metrics);
  assert.deepEqual(reproduced.report.fills, first.report.fills);
  assert.deepEqual(reproduced.report.histories, first.report.histories);
});

test('strategy validation API rejects unsafe and future-looking source with diagnostics', async () => {
  const unsafe = EXAMPLES[0].source.replace('indicator fast = sma(close, fastPeriod)', 'indicator fast = fetch(close)');
  const response = await fetch(url('/api/strategies/validate'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: unsafe })
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.data.compilation.ok, false);
  assert.equal(payload.data.compilation.diagnostics.some(item => item.code === 'DSL_UNKNOWN_FUNCTION'), true);

  const future = EXAMPLES[0].source.replace('sma(close, fastPeriod)', 'lag(close, -1)');
  const futurePayload = await (await fetch(url('/api/strategies/validate'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: future })
  })).json();
  assert.equal(futurePayload.data.compilation.diagnostics.some(item => item.code === 'DSL_FUTURE_BAR_ACCESS'), true);
});

test('valid requests with unavailable data persist a failed run and useful failure details', async () => {
  const response = await fetch(url('/api/backtests'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      strategy: 'buy-and-hold',
      symbol: 'ZZZZ',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
      startingCash: 10000
    })
  });
  const payload = await response.json();
  assert.equal(response.status, 201);
  assert.equal(payload.data.run.state, 'failed');
  assert.equal(payload.data.run.failure.code, 'INSUFFICIENT_MARKET_DATA');

  const reportResponse = await fetch(url(`/api/backtests/${payload.data.run.id}/report`));
  const reportError = await reportResponse.json();
  assert.equal(reportResponse.status, 409);
  assert.equal(reportError.error.code, 'BACKTEST_REPORT_NOT_READY');
});
