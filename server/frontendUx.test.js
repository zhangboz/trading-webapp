'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const appRouteModuleUrl = pathToFileURL(
  path.join(__dirname, '..', 'client', 'src', 'utils', 'appRoute.js')
).href;
const strategyWorkflowModuleUrl = pathToFileURL(
  path.join(__dirname, '..', 'client', 'src', 'utils', 'strategyWorkflow.js')
).href;
const backtestChartModuleUrl = pathToFileURL(
  path.join(__dirname, '..', 'client', 'src', 'utils', 'backtestChart.js')
).href;

test('legacy application hashes retain their existing route shapes', async () => {
  const { buildAppHash, parseAppRoute } = await import(appRouteModuleUrl);

  const cases = [
    ['#/', { page: 'trade' }],
    ['#/strategies', { page: 'strategies' }],
    ['#/runs', { page: 'runs' }],
    ['#/runs/run%20one', { page: 'runs', runId: 'run one' }],
    ['#/experiments', { page: 'experiments' }],
    ['#/experiments/experiment%2Fone', { page: 'experiments', experimentId: 'experiment/one' }],
    ['#/portfolio-strategies', { page: 'portfolio-strategies' }],
    ['#/portfolio-strategies/portfolio%20run', { page: 'portfolio-strategies', portfolioRunId: 'portfolio run' }],
    ['#/datasets', { page: 'datasets' }],
    ['#/datasets/data%2Fone', { page: 'datasets', datasetId: 'data/one' }]
  ];

  for (const [hash, expected] of cases) {
    const parsed = parseAppRoute(hash);
    assert.deepEqual(parsed, expected, hash);
    assert.equal(buildAppHash(parsed), hash, hash);
  }

  assert.deepEqual(parseAppRoute('#/runs/'), { page: 'runs' });
  assert.deepEqual(parseAppRoute('#/unknown'), { page: 'trade' });
});

test('strategy context survives hash serialization and parsing', async () => {
  const { buildAppHash, parseAppRoute } = await import(appRouteModuleUrl);
  const route = {
    page: 'strategies',
    strategyId: 'price channel/研究',
    version: 7,
    datasetId: 'daily prices & splits',
    snapshotId: 'snapshot/2026-07-28',
    fromRun: 'run?source=history',
    experimentId: 'experiment one',
    workflowStep: 'Strategy & rules'
  };

  const hash = buildAppHash(route);
  assert.equal(hash.startsWith('#/strategies?'), true);
  assert.deepEqual(parseAppRoute(hash), {
    ...route,
    version: '7'
  });
});

test('path-owned identifiers are not duplicated in contextual query strings', async () => {
  const { buildAppHash, parseAppRoute } = await import(appRouteModuleUrl);

  const datasetHash = buildAppHash({
    page: 'datasets',
    datasetId: 'dataset one',
    strategyId: 'sma-crossover',
    fromRun: 'bt_123'
  });
  assert.equal(datasetHash, '#/datasets/dataset%20one?strategy=sma-crossover&fromRun=bt_123');
  assert.deepEqual(parseAppRoute(datasetHash), {
    page: 'datasets',
    datasetId: 'dataset one',
    strategyId: 'sma-crossover',
    fromRun: 'bt_123'
  });

  const experimentHash = buildAppHash({
    page: 'experiments',
    experimentId: 'experiment one',
    datasetId: 'dataset one'
  });
  assert.equal(experimentHash, '#/experiments/experiment%20one?dataset=dataset+one');
  assert.deepEqual(parseAppRoute(experimentHash), {
    page: 'experiments',
    experimentId: 'experiment one',
    datasetId: 'dataset one'
  });
});

test('strategy workflow exposes one contextual action for each readiness state', async () => {
  const {
    getStrategyWorkflowAction,
    STRATEGY_WORKFLOW_ACTIONS
  } = await import(strategyWorkflowModuleUrl);

  const draft = getStrategyWorkflowAction({
    source: 'strategy example version 1',
    compilationOk: null
  });
  assert.equal(draft.id, STRATEGY_WORKFLOW_ACTIONS.VALIDATE);
  assert.equal(draft.label, 'Validate strategy');
  assert.equal(draft.disabled, false);

  const invalid = getStrategyWorkflowAction({
    source: 'invalid source',
    compilationOk: false
  });
  assert.equal(invalid.id, STRATEGY_WORKFLOW_ACTIONS.VALIDATE);
  assert.match(invalid.description, /compiler found issues/i);

  const validDraft = getStrategyWorkflowAction({
    source: 'valid source',
    compilationOk: true
  });
  assert.equal(validDraft.id, STRATEGY_WORKFLOW_ACTIONS.SAVE);
  assert.equal(validDraft.label, 'Save version');

  const savedWithoutData = getStrategyWorkflowAction({
    source: 'saved source',
    compilationOk: true,
    isExactSavedSource: true,
    hasDataset: false
  });
  assert.equal(savedWithoutData.id, STRATEGY_WORKFLOW_ACTIONS.CHOOSE_DATASET);
  assert.equal(savedWithoutData.label, 'Choose dataset');

  const ready = getStrategyWorkflowAction({
    source: 'saved source',
    compilationOk: true,
    isExactSavedSource: true,
    hasDataset: true
  });
  assert.equal(ready.id, STRATEGY_WORKFLOW_ACTIONS.RUN);
  assert.equal(ready.label, 'Run backtest');
});

test('strategy workflow explains why an action is disabled', async () => {
  const { getStrategyWorkflowAction } = await import(strategyWorkflowModuleUrl);

  const empty = getStrategyWorkflowAction({ source: '   ' });
  assert.equal(empty.disabled, true);
  assert.match(empty.disabledReason, /choose or duplicate/i);

  const busy = getStrategyWorkflowAction({
    source: 'valid source',
    compilationOk: true,
    busy: 'saving'
  });
  assert.equal(busy.disabled, true);
  assert.match(busy.disabledReason, /saving/i);
});

test('source diagnostic offsets locate and clamp compiler positions', async () => {
  const { getSourceDiagnosticOffset } = await import(strategyWorkflowModuleUrl);
  const source = 'first line\nsecond line\nthird';

  assert.equal(getSourceDiagnosticOffset(source, { line: 1, column: 1 }), 0);
  assert.equal(getSourceDiagnosticOffset(source, { line: 2, column: 3 }), 13);
  assert.equal(getSourceDiagnosticOffset(source, { line: 99, column: 99 }), source.length);
  assert.equal(getSourceDiagnosticOffset(source, { line: -2, column: -4 }), 0);
  assert.equal(getSourceDiagnosticOffset('', {}), 0);
});

test('large intraday backtest charts remain bounded without collapsing timestamps or drawdown extremes', async () => {
  const {
    prepareBacktestChartHistory,
    worstDrawdownPercent
  } = await import(backtestChartModuleUrl);
  const start = Date.UTC(2025, 0, 2, 14, 30);
  const history = Array.from({ length: 100000 }, (_, index) => ({
    timestamp: new Date(start + index * 60000).toISOString(),
    equity: 10000 + Math.sin(index / 200) * 400 + index / 20,
    drawdown: index === 54321 ? 0.95 : Math.abs(Math.sin(index / 1500)) * 0.15
  }));

  const points = prepareBacktestChartHistory(history, 1200);
  assert.ok(points.length <= 2400);
  assert.ok(points.length > 100);
  assert.equal(points[0].time, Math.floor(start / 1000));
  assert.equal(points.at(-1).time, Math.floor((start + 99999 * 60000) / 1000));
  assert.equal(new Set(points.map(point => point.time)).size, points.length);
  assert.equal(worstDrawdownPercent(points), 95);
});
