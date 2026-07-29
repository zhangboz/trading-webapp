'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { compileOrThrow } = require('./strategyRegistry');
const { getExample } = require('./strategyExamples');
const { normalizeExecutionProfile } = require('./executionProfiles');
const {
  PANEL_EXPERIMENT_LIMITS,
  alignPanelSeries,
  createPanelExperimentSpec,
  panelWorkloadPreview
} = require('./panelExperimentSpec');
const {
  PanelExperimentCancelledError,
  compareCandidates,
  runPanelExperiment
} = require('./panelExperimentEngine');
const {
  buildPanelExperimentReport,
  createPanelExperimentDigest,
  panelHeatmap
} = require('./panelExperimentReport');

const CATEGORIES = [
  'us-equity',
  'international-equity',
  'government-bonds',
  'credit-bonds',
  'real-assets'
];
const SYMBOLS = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'];

function marketBars(symbol, count = 40, skipIndex = null) {
  return Array.from({ length: count }, (_, index) => {
    if (index === skipIndex) return null;
    const timestamp = new Date(Date.UTC(2024, 0, 1 + index)).toISOString();
    const close = 100 + index + SYMBOLS.indexOf(symbol);
    return {
      contract: 'MarketBar',
      version: 1,
      symbol,
      timestamp,
      timeframe: '1d',
      open: close - 0.5,
      high: close + 1,
      low: close - 1,
      close,
      volume: 1000 + index,
      source: 'FIXTURE',
      provenance: { fixture: true }
    };
  }).filter(Boolean);
}

function fixture({ count = 40, missing = null } = {}) {
  const compilation = compileOrThrow(getExample('sma-crossover').source);
  const members = SYMBOLS.map((symbol, index) => ({
    symbol,
    category: CATEGORIES[index],
    snapshotId: `snapshot_${symbol}`,
    hash: String(index + 1).repeat(64),
    timeframe: '1d',
    barCount: count,
    provenance: { sourceClass: 'fixture' }
  }));
  const universe = {
    id: 'cross-asset-fixture-v1',
    hash: 'a'.repeat(64),
    label: 'Cross-asset fixture',
    members
  };
  const series = members.map(member => ({
    symbol: member.symbol,
    bars: marketBars(member.symbol, count, member.symbol === missing?.symbol ? missing.index : null)
  }));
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
    universe,
    series
  };
}

function input(overrides = {}) {
  return {
    hypothesis: 'One global trend parameter set should generalize across five asset categories.',
    decisionRule: 'Accept only when locked category breadth and median excess return are positive.',
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5] },
    validation: {
      trainingBars: 10,
      validationBars: 5,
      stepBars: 5,
      lockedTestBars: 10
    },
    executionProfiles: { selection: 'baseline', stress: 'conservative' },
    ...overrides
  };
}

function fakeEngine() {
  return {
    run({ parameters, bars, executionProfile, startingCash, riskFreeRate }) {
      const symbolIndex = SYMBOLS.indexOf(bars[0].symbol);
      const conservative = executionProfile.id === 'conservative-v1'
        || executionProfile.preset === 'conservative-v1';
      const excess = parameters.fastPeriod === 3
        ? 0.01
        : symbolIndex < 2 ? 0.02 : -0.01;
      const stressedExcess = conservative ? excess - 0.02 : excess;
      const benchmarkReturn = 0.005;
      const totalReturn = benchmarkReturn + stressedExcess;
      const periodReturn = (1 + totalReturn) ** (1 / (bars.length - 1)) - 1;
      let equity = startingCash;
      const equityHistory = [{ timestamp: bars[0].timestamp, equity, drawdown: 0 }];
      const returns = [];
      for (let index = 1; index < bars.length; index += 1) {
        equity *= 1 + periodReturn;
        returns.push({ timestamp: bars[index].timestamp, return: periodReturn });
        equityHistory.push({ timestamp: bars[index].timestamp, equity, drawdown: 0 });
      }
      const metrics = {
        totalReturn,
        buyAndHoldReturn: benchmarkReturn,
        excessReturn: stressedExcess,
        annualizedReturn: totalReturn,
        maximumDrawdown: 0.05 + symbolIndex * 0.01 + (parameters.fastPeriod === 2 ? 0.01 : 0),
        sharpeRatio: stressedExcess * 20,
        completedRoundTrips: parameters.fastPeriod === 3 ? 6 : 4,
        exposurePercentage: 0.5,
        turnover: 2,
        totalFees: conservative ? 20 : 10,
        modeledSlippage: conservative ? 25 : 0,
        returnObservationCount: returns.length,
        endingEquity: equity,
        annualRiskFreeRate: riskFreeRate
      };
      return {
        executionProfile: normalizeExecutionProfile(executionProfile),
        metrics,
        warnings: [],
        benchmark: { totalReturn: benchmarkReturn },
        fills: [],
        roundTrips: Array.from({ length: metrics.completedRoundTrips }, () => ({
          pnl: 1,
          holdingBars: 2
        })),
        histories: {
          equity: equityHistory,
          returns,
          positions: bars.map(bar => ({ timestamp: bar.timestamp, quantity: 1 }))
        }
      };
    }
  };
}

test('panel spec freezes protocol, ordered snapshots, common sessions, defaults, and hashes', () => {
  const values = fixture();
  const first = createPanelExperimentSpec(input(), {
    ...values,
    createdAt: '2026-07-29T00:00:00.000Z'
  });
  const second = createPanelExperimentSpec(input(), {
    ...values,
    createdAt: '2026-07-30T00:00:00.000Z'
  });
  assert.equal(first.contract, 'PanelWalkForwardSpec');
  assert.equal(first.hash, second.hash);
  assert.notEqual(first.createdAt, second.createdAt);
  assert.equal(first.universe.members[0].symbol, 'AAA');
  assert.equal(first.universe.categories.length, 5);
  assert.equal(first.commonSessions.commonBarCount, 40);
  assert.equal(first.workload.candidateCount, 2);
  assert.equal(first.workload.foldCount, 4);
  assert.equal(first.workload.totalEvaluations, 90);
  assert.deepEqual(first.deterministicTieBreaker, [
    'category-balanced-median-excess-return-descending',
    'benchmark-win-breadth-descending',
    'category-balanced-median-maximum-drawdown-ascending',
    'canonical-parameters-ascending'
  ]);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.universe.members), true);

  const changedProtocol = createPanelExperimentSpec(input({
    hypothesis: 'A materially different preregistered hypothesis changes the evidence identity.'
  }), values);
  assert.notEqual(changedProtocol.hash, first.hash);
});

test('panel validation defaults are the preregistered 756/252/252/504 schedule', () => {
  const values = fixture({ count: 1600 });
  const spec = createPanelExperimentSpec(input({ validation: undefined }), values);
  assert.deepEqual(spec.validation, {
    mode: 'rolling',
    trainingBars: 756,
    validationBars: 252,
    stepBars: 252,
    lockedTestBars: 504
  });
  assert.equal(spec.workload.foldCount, 1);
});

test('exact timestamp intersection is common to every member and preview is chronological', () => {
  const values = fixture({ missing: { symbol: 'CCC', index: 3 } });
  const aligned = alignPanelSeries(values.series, values.universe.members);
  assert.equal(aligned.metadata.commonBarCount, 39);
  assert.equal(aligned.metadata.droppedBarCounts.CCC, 0);
  assert.equal(aligned.metadata.droppedBarCounts.AAA, 1);

  const spec = createPanelExperimentSpec(input(), values);
  const preview = panelWorkloadPreview(spec, values.series);
  assert.equal(preview.commonSessions.commonBarCount, 39);
  assert.ok(preview.folds[0].trainingRange.lastTimestamp < preview.folds[0].validationRange.firstTimestamp);
  assert.ok(preview.folds.at(-1).validationRange.lastTimestamp < preview.lockedTest.firstTimestamp);
});

test('panel protocol rejects missing preregistration, wrong category count, excessive candidates, and excessive folds', () => {
  const values = fixture();
  assert.throws(
    () => createPanelExperimentSpec(input({ hypothesis: '' }), values),
    error => error.apiCode === 'INVALID_PANEL_RESEARCH_PROTOCOL'
  );
  assert.throws(
    () => createPanelExperimentSpec(input(), {
      ...values,
      universe: { ...values.universe, members: values.universe.members.slice(0, 4) },
      series: values.series.slice(0, 4)
    }),
    error => error.apiCode === 'INVALID_PANEL_CATEGORY_COUNT'
  );
  assert.throws(
    () => createPanelExperimentSpec(input({
      searchSpace: {
        fastPeriod: Array.from({ length: PANEL_EXPERIMENT_LIMITS.maxCandidates + 1 }, (_, index) => index + 2),
        slowPeriod: [100]
      }
    }), values),
    error => error.apiCode === 'PANEL_CANDIDATE_LIMIT'
  );
  const long = fixture({ count: 100 });
  assert.throws(
    () => createPanelExperimentSpec(input({
      validation: { trainingBars: 10, validationBars: 2, stepBars: 2, lockedTestBars: 2 }
    }), long),
    error => error.apiCode === 'PANEL_FOLD_LIMIT'
  );

  const wideMembers = Array.from({ length: 50 }, (_, index) => ({
    symbol: `S${index}`,
    category: CATEGORIES[index % CATEGORIES.length],
    snapshotId: `snapshot_S${index}`,
    hash: (index % 16).toString(16).repeat(64),
    timeframe: '1d'
  }));
  const wideUniverse = {
    id: 'wide-fixture-v1',
    hash: 'b'.repeat(64),
    members: wideMembers
  };
  const wideSeries = wideMembers.map(member => ({
    symbol: member.symbol,
    bars: marketBars(member.symbol, 36)
  }));
  assert.throws(
    () => createPanelExperimentSpec(input({
      searchSpace: {
        fastPeriod: Array.from({ length: 20 }, (_, index) => index + 2),
        slowPeriod: [100]
      },
      validation: { trainingBars: 10, validationBars: 2, stepBars: 2, lockedTestBars: 2 }
    }), {
      compiled: values.compiled,
      strategy: values.strategy,
      universe: wideUniverse,
      series: wideSeries
    }),
    error => error.apiCode === 'PANEL_EVALUATION_LIMIT'
  );
});

test('cash proxy identity is explicit context and cannot silently change cash accounting', () => {
  const values = fixture();
  const supportSeries = [{
    symbol: 'BIL',
    role: 'cash-proxy',
    snapshotId: 'snapshot_BIL',
    hash: 'f'.repeat(64),
    timeframe: '1d'
  }];
  const spec = createPanelExperimentSpec(input({
    supportSeries,
    cashProxy: { mode: 'risk-context-only', symbol: 'BIL' }
  }), values);
  assert.deepEqual(spec.cashProxy, {
    mode: 'risk-context-only',
    supportSymbol: 'BIL',
    appliedToReturns: false,
    interpretation: 'Investable cash proxy supplied for context; no cash yield is accrued by the reference engine.'
  });
  assert.throws(
    () => createPanelExperimentSpec(input({
      supportSeries,
      cashProxy: { mode: 'cash-accrual', symbol: 'BIL' }
    }), values),
    error => error.apiCode === 'UNSUPPORTED_PANEL_CASH_PROXY_ACCOUNTING'
  );
});

test('candidate ordering uses category-balanced score, breadth, drawdown, then canonical parameters', () => {
  const base = {
    panel: {
      categoryBalancedMedianExcessReturn: 0.01,
      benchmarkWinCount: 3,
      medianMaximumDrawdown: 0.1
    }
  };
  assert.ok(compareCandidates(
    { ...base, parameters: { x: 1 } },
    { panel: { ...base.panel, categoryBalancedMedianExcessReturn: 0 }, parameters: { x: 2 } }
  ) < 0);
  assert.ok(compareCandidates(
    { ...base, panel: { ...base.panel, benchmarkWinCount: 4 }, parameters: { x: 2 } },
    { ...base, parameters: { x: 1 } }
  ) < 0);
  assert.ok(compareCandidates(
    { ...base, panel: { ...base.panel, medianMaximumDrawdown: 0.09 }, parameters: { x: 2 } },
    { ...base, parameters: { x: 1 } }
  ) < 0);
  assert.ok(compareCandidates(
    { ...base, parameters: { x: 1 } },
    { ...base, parameters: { x: 2 } }
  ) < 0);
});

test('one global parameter set is selected per fold and evaluated over all members and costs', () => {
  const values = fixture();
  const spec = createPanelExperimentSpec(input(), values);
  const progress = [];
  const result = runPanelExperiment({
    spec,
    compiled: values.compiled,
    series: values.series,
    engine: fakeEngine(),
    onProgress: item => progress.push(item)
  });
  assert.equal(result.contract, 'PanelExperimentResult');
  assert.equal(result.folds.length, 4);
  assert.ok(result.folds.every(fold => fold.selectedParameters.fastPeriod === 3));
  assert.ok(result.folds.every(fold => fold.validation.members.length === 5));
  assert.ok(result.folds.every(fold => fold.conservative.members.length === 5));
  assert.deepEqual(result.selected.parameters, { fastPeriod: 3, slowPeriod: 5 });
  assert.equal(result.parameterStability.dominantShare, 1);
  assert.equal(result.outOfSample.panel.memberCount, 5);
  assert.equal(result.outOfSample.panel.categoryCount, 5);
  assert.equal(result.outOfSample.interpretation, 'The panel metrics are not returns from an investable portfolio.');
  assert.equal(result.lockedTest.members.length, 5);
  assert.equal(result.evaluations.length, spec.workload.totalEvaluations);
  assert.equal(progress.at(-1).completedEvaluations, spec.workload.totalEvaluations);
  assert.match(result.resultHash, /^[a-f0-9]{64}$/);
  assert.ok(result.warnings.some(item => item.code === 'PANEL_EVIDENCE_IS_NOT_PORTFOLIO_PERFORMANCE'));
  assert.ok(result.warnings.some(item => item.code === 'PANEL_EDGE_DISAPPEARS_UNDER_CONSERVATIVE_COSTS'));

  for (const fold of result.folds) {
    const selectedParameters = new Set(result.evaluations
      .filter(item => item.fold === fold.fold && item.role === 'panel-validation-member')
      .map(item => JSON.stringify(item.parameters)));
    assert.equal(selectedParameters.size, 1);
    assert.deepEqual(JSON.parse([...selectedParameters][0]), fold.selectedParameters);
  }
});

test('future validation and locked bars cannot change earlier panel training selection', () => {
  const values = fixture();
  const spec = createPanelExperimentSpec(input({
    executionProfiles: { selection: 'baseline', stress: 'baseline' }
  }), values);
  const changedSeries = values.series.map(item => ({
    symbol: item.symbol,
    bars: item.bars.map((bar, index) => index < 10 ? bar : {
      ...bar,
      open: bar.open * (1 + index / 50),
      high: bar.high * (1 + index / 50),
      low: bar.low * (1 + index / 50),
      close: bar.close * (1 + index / 50)
    })
  }));
  const original = runPanelExperiment({
    spec,
    compiled: values.compiled,
    series: values.series
  });
  const futureChanged = runPanelExperiment({
    spec,
    compiled: values.compiled,
    series: changedSeries
  });
  assert.deepEqual(
    futureChanged.folds[0].training.leaderboard,
    original.folds[0].training.leaderboard
  );
  assert.deepEqual(
    futureChanged.folds[0].selectedParameters,
    original.folds[0].selectedParameters
  );
});

test('panel execution observes cancellation before the next member evaluation', () => {
  const values = fixture();
  const spec = createPanelExperimentSpec(input(), values);
  assert.throws(
    () => runPanelExperiment({
      spec,
      compiled: values.compiled,
      series: values.series,
      engine: fakeEngine(),
      shouldCancel: () => true
    }),
    error => error instanceof PanelExperimentCancelledError
  );
});

test('experiment worker dispatches panel specs without changing the existing message contract', async () => {
  const values = fixture({ count: 20 });
  const spec = createPanelExperimentSpec(input({
    searchSpace: { fastPeriod: [2], slowPeriod: [5] },
    validation: { trainingBars: 10, validationBars: 5, stepBars: 5, lockedTestBars: 5 },
    executionProfiles: { selection: 'baseline', stress: 'baseline' }
  }), values);
  const cancellationFlag = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const messages = await new Promise((resolve, reject) => {
    const received = [];
    const worker = new Worker(path.join(__dirname, 'experimentWorkerThread.js'), {
      workerData: {
        spec,
        compiled: values.compiled,
        series: values.series,
        cancellationFlag
      }
    });
    worker.on('message', message => {
      received.push(message);
      if (message.type === 'error') reject(new Error(`${message.error.code}: ${message.error.message}`));
      if (message.type === 'result') resolve(received);
    });
    worker.on('error', reject);
    worker.on('exit', code => {
      if (code !== 0) reject(new Error(`Panel experiment worker exited with ${code}`));
    });
  });
  const resultMessage = messages.find(item => item.type === 'result');
  assert.equal(resultMessage.result.contract, 'PanelExperimentResult');
  assert.equal(messages.filter(item => item.type === 'evaluation').length, spec.workload.totalEvaluations);
  assert.ok(messages.some(item => item.type === 'progress'));
});

test('digest, heatmap, Markdown, and HTML expose human evidence without claiming a portfolio return', () => {
  const values = fixture();
  const spec = createPanelExperimentSpec(input(), values);
  const result = runPanelExperiment({
    spec,
    compiled: values.compiled,
    series: values.series,
    engine: fakeEngine()
  });
  const digest = createPanelExperimentDigest(spec, result);
  const heatmap = panelHeatmap(result);
  const report = buildPanelExperimentReport(spec, result);
  assert.equal(digest.contract, 'PanelExperimentDigest');
  assert.match(digest.conclusion, /Locked-test/);
  assert.match(digest.interpretation, /not a portfolio return/i);
  assert.ok(digest.costSensitivity.lockedConservative);
  assert.equal(heatmap.rows.length, 5);
  assert.equal(heatmap.columns.length, spec.workload.foldCount + 1);
  assert.equal(heatmap.rows[0].cells.at(-1).columnId, 'locked-test');
  assert.equal(report.contract, 'PanelExperimentReport');
  assert.match(report.markdown, /not portfolio returns/i);
  assert.match(report.markdown, /Conservative cost stress/);
  assert.match(report.html, /not portfolio returns/i);
  assert.match(report.html, /Validation excess-return heatmap/);
  assert.match(report.reportHash, /^[a-f0-9]{64}$/);
});
