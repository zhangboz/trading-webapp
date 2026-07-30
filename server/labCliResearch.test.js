'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  compactRun,
  compactSnapshotVerification,
  gridFrom,
  parametersFrom,
  resolveDatasetSelection,
  resolveStrategySelection
} = require('./labCliResearch');

const SNAPSHOT = {
  id: 'mds_spy',
  hash: 'a'.repeat(64),
  symbol: 'SPY',
  timeframe: '1d',
  firstTimestamp: '2020-01-02T00:00:00.000Z',
  lastTimestamp: '2020-12-31T00:00:00.000Z',
  barCount: 252,
  sources: ['TIINGO']
};

function dataset(overrides = {}) {
  return {
    id: 'ds_spy',
    name: 'SPY adjusted',
    state: 'ready',
    provider: { id: 'tiingo-eod', kind: 'real-provider' },
    symbol: 'SPY',
    timeframe: '1d',
    adjustmentStatus: 'provider-adjusted',
    currentRevisionId: 'dsrev_spy',
    currentSnapshot: { id: SNAPSHOT.id, hash: SNAPSHOT.hash },
    requestedRange: { startDate: '2020-01-01', endDate: '2020-12-31' },
    availableRange: {
      firstTimestamp: SNAPSHOT.firstTimestamp,
      lastTimestamp: SNAPSHOT.lastTimestamp,
      barCount: SNAPSHOT.barCount
    },
    quality: { status: 'valid', valid: true },
    ...overrides
  };
}

function services(items = [dataset()]) {
  return {
    datasets: {
      listDatasets: () => items,
      getDataset: id => {
        const found = items.find(item => item.id === id);
        if (!found) throw new Error(`missing ${id}`);
        return found;
      },
      datasetForSnapshot: id => items.find(item => item.currentSnapshot?.id === id) || null
    },
    backtests: {
      getMarketDataSnapshot: id => ({ ...SNAPSHOT, id })
    }
  };
}

const STRATEGY = {
  id: 'sma-crossover',
  version: 3,
  contentHash: 'b'.repeat(64),
  astHash: 'c'.repeat(64),
  language: 'trading-dsl',
  languageVersion: 1,
  parameterSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      fastPeriod: { type: 'integer', default: 10 },
      slowPeriod: { type: 'integer', default: 30 },
      enabled: { type: 'boolean', default: true }
    }
  }
};

test('dataset selectors resolve immutable identity and friendly Tiingo aliases', () => {
  const selected = resolveDatasetSelection({
    symbol: 'spy',
    timeframe: '1d',
    'source-kind': 'tiingo'
  }, services());

  assert.equal(selected.identity.datasetId, 'ds_spy');
  assert.equal(selected.identity.datasetRevisionId, 'dsrev_spy');
  assert.equal(selected.identity.snapshotId, SNAPSHOT.id);
  assert.equal(selected.identity.snapshotHash, SNAPSHOT.hash);
  assert.equal(selected.identity.provenance.category, 'real-historical');
  assert.equal(selected.identity.provenance.synthetic, false);
});

test('dataset selectors return bounded candidates instead of guessing ambiguity', () => {
  const duplicate = dataset({
    id: 'ds_spy_raw',
    name: 'SPY raw',
    adjustmentStatus: 'raw',
    currentSnapshot: { id: 'mds_spy_raw', hash: 'd'.repeat(64) }
  });
  assert.throws(
    () => resolveDatasetSelection({
      symbol: 'SPY',
      timeframe: '1d',
      'source-kind': 'real'
    }, services([dataset(), duplicate])),
    error => {
      assert.equal(error.apiCode, 'DATASET_SELECTION_AMBIGUOUS');
      assert.equal(error.desiredExitCode, 2);
      assert.equal(error.details.candidates.length, 2);
      return true;
    }
  );
});

test('an explicit dataset defaults to its current snapshot and cross-checks filters', () => {
  const selected = resolveDatasetSelection({
    'dataset-id': 'ds_spy',
    symbol: 'SPY'
  }, services());
  assert.equal(selected.identity.snapshotId, SNAPSHOT.id);

  assert.throws(
    () => resolveDatasetSelection({
      'dataset-id': 'ds_spy',
      symbol: 'QQQ'
    }, services()),
    error => {
      assert.equal(error.apiCode, 'DATASET_SELECTION_MISMATCH');
      assert.equal(error.desiredExitCode, 2);
      return true;
    }
  );
});

test('latest strategy selection and repeated parameter flags resolve exact types', () => {
  const backtests = {
    listStrategies: () => [{ id: STRATEGY.id, latestVersion: STRATEGY.version }],
    getStrategyVersion: (id, version) => ({ ...STRATEGY, id, version })
  };
  const selected = resolveStrategySelection({
    strategy: STRATEGY.id,
    version: 'latest'
  }, backtests);
  assert.equal(selected.identity.strategyVersion, 3);
  assert.equal(selected.identity.strategyHash, STRATEGY.contentHash);

  assert.deepEqual(parametersFrom({
    set: ['fastPeriod=12', 'slowPeriod=40', 'enabled=false']
  }, STRATEGY), {
    fastPeriod: 12,
    slowPeriod: 40,
    enabled: false
  });
  assert.deepEqual(gridFrom({
    grid: ['fastPeriod=5,10,20', 'slowPeriod=30,60']
  }, STRATEGY), {
    fastPeriod: { values: [5, 10, 20] },
    slowPeriod: { values: [30, 60] }
  });
  assert.throws(
    () => parametersFrom({ set: ['fastPeriod=10', 'fastPeriod=20'] }, STRATEGY),
    error => error.apiCode === 'CLI_DUPLICATE_PARAMETER'
  );
});

test('backtest summaries lead with benchmark, risk, provenance, and exact identity', () => {
  const run = {
    id: 'bt_1',
    state: 'completed',
    strategy: {
      id: STRATEGY.id,
      version: STRATEGY.version,
      contentHash: STRATEGY.contentHash,
      parameters: { fastPeriod: 10, slowPeriod: 30 }
    },
    symbol: 'SPY',
    timeframe: '1d',
    dateRange: { start: '2020-01-01', end: '2020-12-31' },
    data: {
      datasetId: 'ds_spy',
      snapshot: { id: SNAPSHOT.id, hash: SNAPSHOT.hash },
      provenance: { sources: ['TIINGO'] }
    },
    metrics: {
      totalReturn: 0.1,
      buyAndHoldReturn: 0.2,
      excessReturn: -0.1,
      maximumDrawdown: 0.12,
      sharpeRatio: 0.7,
      endingEquity: 11000,
      completedRoundTrips: 5,
      fillCount: 11
    },
    report: {
      marketData: {
        dataset: { providerKind: 'real-provider', adjustmentStatus: 'provider-adjusted' },
        sources: ['TIINGO']
      },
      warnings: [{ code: 'UNDERPERFORMS_BUY_AND_HOLD', message: 'Below benchmark.' }]
    }
  };
  const summary = compactRun(run);
  assert.equal(summary.conclusion.verdict, 'underperformed');
  assert.match(summary.conclusion.statement, /10\.00 percentage points/);
  assert.equal(summary.metrics.maximumDrawdown, 0.12);
  assert.equal(summary.metrics.sharpeRatio, 0.7);
  assert.equal(summary.identity.dataset.provenance.category, 'real-historical');
  assert.equal(summary.identity.dataset.snapshotHash, SNAPSHOT.hash);
  assert.match(summary.appHash, /^#\/runs\/bt_1\?/);
});

test('snapshot verification removes unbounded provenance while retaining evidence', () => {
  const compact = compactSnapshotVerification({
    datasetId: 'ds_spy',
    snapshot: {
      ...SNAPSHOT,
      provenance: Array.from({ length: 100 }, (_, index) => ({ index })),
      dataset: {
        id: 'ds_spy',
        providerId: 'tiingo-eod',
        providerKind: 'real-provider',
        adjustmentStatus: 'provider-adjusted'
      },
      qualityReport: { status: 'valid' }
    },
    matches: true,
    currentHash: SNAPSHOT.hash,
    counts: { changed: 21, added: 0, missing: 0 },
    changed: Array.from({ length: 21 }, (_, index) => ({ index })),
    added: [],
    missing: []
  });
  assert.equal(compact.matches, true);
  assert.equal(compact.snapshot.hash, SNAPSHOT.hash);
  assert.equal(Object.hasOwn(compact.snapshot, 'provenance'), false);
  assert.equal(compact.differences.changed.length, 20);
  assert.equal(compact.differences.truncated, true);
});
