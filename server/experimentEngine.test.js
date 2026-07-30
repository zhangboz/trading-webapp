'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compileOrThrow } = require('./strategyRegistry');
const { getExample } = require('./strategyExamples');
const { createMarketDataSnapshot } = require('./marketDataSnapshot');
const { createExperimentSpec } = require('./experimentSpec');
const { runExperiment } = require('./experimentEngine');

function bars(count, mutate = () => null) {
  return Array.from({ length: count }, (_, index) => {
    const wave = Math.sin(index / 2) * 8 + index * 0.15;
    const override = mutate(index) || {};
    const close = override.close ?? 100 + wave;
    const open = override.open ?? close - Math.cos(index) * 1.5;
    return {
      contract: 'MarketBar', version: 1, symbol: 'TEST',
      timestamp: new Date(Date.UTC(2025, 0, 1 + index)).toISOString(), timeframe: '1d',
      open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close,
      volume: 1000 + index, source: 'FIXTURE', provenance: { fixture: true, mutation: Boolean(override.close) }
    };
  });
}

function setup(market, input) {
  const compilation = compileOrThrow(getExample('sma-crossover').source);
  const snapshot = createMarketDataSnapshot(market, { createdAt: '2026-07-18T00:00:00.000Z' });
  const strategy = {
    id: compilation.compiled.id,
    version: compilation.compiled.strategyVersion,
    language: compilation.language,
    languageVersion: compilation.languageVersion,
    contentHash: compilation.sourceHash,
    astHash: compilation.astHash
  };
  const spec = createExperimentSpec(input, {
    compiled: compilation.compiled,
    strategy,
    marketData: snapshot,
    createdAt: '2026-07-18T00:00:00.000Z'
  });
  return { compilation, snapshot, spec };
}

test('parameter sweep returns every candidate in stable order with deterministic ties and cost stress', () => {
  const market = bars(45);
  const { compilation, spec } = setup(market, {
    type: 'parameter-sweep',
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5, 8] },
    objective: 'total-return',
    executionProfiles: { selection: 'baseline', stress: 'conservative' }
  });
  const first = runExperiment({ spec, compiled: compilation.compiled, bars: market });
  const second = runExperiment({ spec, compiled: compilation.compiled, bars: market });
  assert.deepEqual(second, first);
  assert.equal(first.leaderboard.length, 4);
  assert.equal(first.evaluations.filter(item => item.role === 'sweep-candidate').length, 4);
  assert.equal(first.evaluations.length, 5);
  assert.deepEqual(
    first.evaluations.filter(item => item.role === 'sweep-candidate').map(item => item.parameters),
    spec.candidates
  );
  assert.equal(first.workload.candidateCount, 4);
  assert.ok(first.costComparison);
  assert.ok(first.warnings.some(item => item.code === 'NO_OUT_OF_SAMPLE_VALIDATION'));
  assert.equal(first.warnings.every(item => item.scope?.kind && item.scope.kind !== 'individual-candidate'), true);
  assert.equal(first.leaderboard.every(item => item.warnings.every(warning => warning.scope?.kind === 'individual-candidate')), true);
  assert.ok(first.selected.histories?.equity?.length);
});

test('top-level sweep warnings belong only to the selected result or experiment protocol', () => {
  const market = bars(20);
  const { compilation, spec } = setup(market, {
    type: 'parameter-sweep',
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5] },
    objective: 'total-return',
    executionProfiles: { selection: 'baseline', stress: 'baseline' }
  });
  const engine = {
    run({ parameters }) {
      return {
        executionProfile: { id: 'baseline-v1' },
        metrics: {
          totalReturn: parameters.fastPeriod / 100,
          completedRoundTrips: 5,
          maximumDrawdown: 0.1,
          buyAndHoldReturn: 0
        },
        warnings: [{ code: `ONLY_CANDIDATE_${parameters.fastPeriod}`, message: 'Candidate-specific warning', evidence: { fastPeriod: parameters.fastPeriod } }],
        benchmark: { totalReturn: 0 },
        fills: [],
        roundTrips: [],
        histories: { equity: [{ timestamp: market[0].timestamp, equity: 10000 }], positions: [], returns: [] }
      };
    }
  };
  const result = runExperiment({ spec, compiled: compilation.compiled, bars: market, engine });
  assert.equal(result.selected.parameters.fastPeriod, 3);
  assert.equal(result.warnings.some(item => item.code === 'ONLY_CANDIDATE_2'), false);
  const selectedWarning = result.warnings.find(item => item.code === 'ONLY_CANDIDATE_3');
  assert.equal(selectedWarning.scope.kind, 'selected-result');
  assert.equal(selectedWarning.scope.candidateIndex, result.selected.candidateIndex);
  assert.equal(result.leaderboard.find(item => item.parameters.fastPeriod === 2).warnings[0].scope.kind, 'individual-candidate');
});

test('walk-forward selects on training only and evaluates the chosen parameters on later bars', () => {
  const market = bars(50);
  const { compilation, spec } = setup(market, {
    type: 'walk-forward',
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5, 8] },
    validation: { mode: 'rolling', trainingBars: 20, validationBars: 5, stepBars: 5, lockedTestBars: 5 },
    objective: 'total-return'
  });
  const result = runExperiment({ spec, compiled: compilation.compiled, bars: market });
  assert.equal(result.folds.length, 5);
  assert.equal(result.workload.totalEvaluations, result.evaluations.length);
  for (const fold of result.folds) {
    assert.ok(fold.windows.training.lastTimestamp < fold.windows.validation.firstTimestamp);
    assert.equal(fold.training.leaderboard.length, 4);
    assert.deepEqual(fold.selectedParameters, fold.training.leaderboard[0].parameters);
  }
  assert.ok(result.outOfSample.metrics);
  assert.equal(result.lockedTest.data.barCount, 5);
  assert.ok(result.parameterStability.method.includes('most frequently'));
  assert.ok(result.costComparison);
  assert.equal(result.warnings.every(item => item.scope?.kind), true);
  assert.equal(result.lockedTest.warnings.every(item => item.scope?.kind === 'locked-test'), true);
});

test('mutating future validation and locked-test bars cannot change earlier training selection or signals', () => {
  const originalBars = bars(50);
  const changedValidationBars = bars(50, index => index >= 20 && index < 25 ? { close: 500 + index, open: 490 + index } : null);
  const changedLockedBars = bars(50, index => index >= 45 ? { close: 900 + index, open: 880 + index } : null);
  const input = {
    type: 'walk-forward',
    searchSpace: { fastPeriod: [2, 3, 4], slowPeriod: [6, 8] },
    validation: { mode: 'rolling', trainingBars: 20, validationBars: 5, stepBars: 5, lockedTestBars: 5 },
    objective: 'total-return'
  };
  const original = setup(originalBars, input);
  const changedValidation = setup(changedValidationBars, input);
  const changedLocked = setup(changedLockedBars, input);
  const first = runExperiment({ spec: original.spec, compiled: original.compilation.compiled, bars: originalBars });
  const futureChanged = runExperiment({ spec: changedValidation.spec, compiled: changedValidation.compilation.compiled, bars: changedValidationBars });
  const testChanged = runExperiment({ spec: changedLocked.spec, compiled: changedLocked.compilation.compiled, bars: changedLockedBars });

  assert.deepEqual(futureChanged.folds[0].selectedParameters, first.folds[0].selectedParameters);
  const firstTraining = first.evaluations.filter(item => item.fold === 1 && item.role === 'training-candidate');
  const changedTraining = futureChanged.evaluations.filter(item => item.fold === 1 && item.role === 'training-candidate');
  assert.deepEqual(changedTraining.map(item => ({ parameters: item.parameters, fills: item.fills, histories: item.histories })), firstTraining.map(item => ({ parameters: item.parameters, fills: item.fills, histories: item.histories })));
  assert.deepEqual(testChanged.folds.map(item => item.selectedParameters), first.folds.map(item => item.selectedParameters));
  assert.deepEqual(testChanged.folds.map(item => item.training.leaderboard), first.folds.map(item => item.training.leaderboard));
});
