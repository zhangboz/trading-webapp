'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compileOrThrow } = require('./strategyRegistry');
const { getExample } = require('./strategyExamples');
const { createMarketDataSnapshot } = require('./marketDataSnapshot');
const { createExperimentSpec, parameterGrid, workloadPreview } = require('./experimentSpec');

function bars(count) {
  return Array.from({ length: count }, (_, index) => {
    const timestamp = new Date(Date.UTC(2025, 0, 1 + index)).toISOString();
    return {
      contract: 'MarketBar', version: 1, symbol: 'TEST', timestamp, timeframe: '1d',
      open: 100 + index, high: 102 + index, low: 99 + index, close: 101 + index,
      volume: 1000 + index, source: 'FIXTURE', provenance: { fixture: true }
    };
  });
}

function context(count = 50) {
  const compilation = compileOrThrow(getExample('sma-crossover').source);
  const market = bars(count);
  const snapshot = createMarketDataSnapshot(market, { createdAt: '2026-07-18T00:00:00.000Z' });
  return {
    compiled: compilation.compiled,
    strategy: {
      id: compilation.compiled.id,
      version: compilation.compiled.strategyVersion,
      language: compilation.language,
      languageVersion: compilation.languageVersion,
      contentHash: compilation.sourceHash,
      astHash: compilation.astHash
    },
    marketData: snapshot,
    bars: market
  };
}

test('bounded numeric grids enumerate every combination in declared stable order', () => {
  const { compiled } = context();
  const grid = parameterGrid(compiled, {
    fastPeriod: { start: 2, end: 4, step: 1 },
    slowPeriod: { values: [10, 20] }
  });
  assert.equal(grid.candidateCount, 6);
  assert.deepEqual(grid.candidates, [
    { fastPeriod: 2, slowPeriod: 10 },
    { fastPeriod: 2, slowPeriod: 20 },
    { fastPeriod: 3, slowPeriod: 10 },
    { fastPeriod: 3, slowPeriod: 20 },
    { fastPeriod: 4, slowPeriod: 10 },
    { fastPeriod: 4, slowPeriod: 20 }
  ]);
});

test('experiment specs are immutable, hash exact dependencies, and preview chronological windows', () => {
  const values = context(50);
  const spec = createExperimentSpec({
    type: 'walk-forward',
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5, 8] },
    validation: { mode: 'expanding', trainingBars: 20, validationBars: 5, stepBars: 5, lockedTestBars: 5 },
    objective: 'excess-return',
    constraints: { minimumCompletedRoundTrips: 1, maximumDrawdown: 0.5 },
    executionProfiles: { selection: 'baseline', stress: 'conservative' },
    startingCash: 25000
  }, { ...values, createdAt: '2026-07-18T00:00:00.000Z' });
  const second = createExperimentSpec({
    type: 'walk-forward',
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5, 8] },
    validation: { mode: 'expanding', trainingBars: 20, validationBars: 5, stepBars: 5, lockedTestBars: 5 },
    objective: 'excess-return',
    constraints: { minimumCompletedRoundTrips: 1, maximumDrawdown: 0.5 },
    executionProfiles: { selection: 'baseline', stress: 'conservative' },
    startingCash: 25000
  }, { ...values, createdAt: '2026-07-19T00:00:00.000Z' });
  assert.equal(second.hash, spec.hash);
  assert.notEqual(second.createdAt, spec.createdAt);
  assert.equal(Object.isFrozen(spec), true);
  assert.equal(Object.isFrozen(spec.marketData), true);
  const preview = workloadPreview(spec, values.bars);
  assert.equal(preview.candidateCount, 4);
  assert.equal(preview.foldCount, 5);
  assert.equal(preview.totalEvaluations, 32);
  assert.equal(preview.folds[0].trainingStart, 0);
  assert.equal(preview.folds[1].trainingStart, 0);
  assert.ok(preview.folds[0].trainingRange.lastTimestamp < preview.folds[0].validationRange.firstTimestamp);
  assert.equal(preview.lockedTest.barCount, 5);
});

test('candidate, fold, and total evaluation limits reject excessive workloads', () => {
  const values = context(100);
  assert.throws(() => createExperimentSpec({
    type: 'parameter-sweep',
    searchSpace: { fastPeriod: { start: 2, end: 102, step: 1 }, slowPeriod: [200, 201, 202] }
  }, values), error => ['PARAMETER_VALUE_LIMIT', 'EXPERIMENT_CANDIDATE_LIMIT'].includes(error.apiCode));
  assert.throws(() => createExperimentSpec({
    type: 'walk-forward',
    searchSpace: { fastPeriod: [2], slowPeriod: [5] },
    validation: { trainingBars: 95, validationBars: 10, stepBars: 10 }
  }, values), error => error.apiCode === 'INSUFFICIENT_BARS_FOR_WALK_FORWARD');
  assert.throws(() => createExperimentSpec({
    type: 'parameter-sweep',
    searchSpace: { fastPeriod: [2], slowPeriod: [5] },
    validation: { lockedTestBars: 5 }
  }, values), error => error.apiCode === 'LOCKED_TEST_REQUIRES_WALK_FORWARD');
});
