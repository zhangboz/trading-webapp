'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const initSqlJs = require('sql.js');
const { applyBacktestSchema } = require('./backtestSchema');
const { createBacktestService } = require('./backtestService');
const { createExperimentService } = require('./experimentService');

function marketBars(count = 70) {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + Math.sin(index / 3) * 10 + index * 0.1;
    return {
      contract: 'MarketBar', version: 1, symbol: 'TEST',
      timestamp: new Date(Date.UTC(2025, 0, 1 + index)).toISOString(), timeframe: '1d',
      open: close - Math.cos(index), high: close + 2, low: close - 2, close,
      volume: 1000 + index, source: 'FIXTURE', provenance: { fixture: true }
    };
  });
}

async function harness({ count = 70, autoStart = true, experimentOptions = {} } = {}) {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`CREATE TABLE price_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, date TEXT NOT NULL,
    open REAL, high REAL, low REAL, close REAL, volume REAL, source TEXT DEFAULT 'fixture',
    UNIQUE(symbol, date, source)
  )`);
  applyBacktestSchema(database);
  const queries = [];
  const queryAll = (sql, params = []) => {
    queries.push(String(sql).replace(/\s+/g, ' ').trim());
    const statement = database.prepare(sql);
    try {
      statement.bind(params);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally { statement.free(); }
  };
  const queryOne = (sql, params = []) => queryAll(sql, params)[0] || null;
  const runSQL = (sql, params = []) => database.run(sql, params);
  const write = work => {
    database.run('BEGIN IMMEDIATE');
    try {
      const result = work();
      database.run('COMMIT');
      return result;
    } catch (error) {
      database.run('ROLLBACK');
      throw error;
    }
  };
  const bars = marketBars(count);
  const backtestService = createBacktestService({
    queryAll, queryOne, runSQL, write,
    loadMarketBars: () => bars.map(item => ({ ...item, provenance: { ...item.provenance } }))
  });
  const marketDataSnapshotId = backtestService.resolveMarketDataSnapshot({
    symbol: 'TEST', timeframe: '1d', startDate: bars[0].timestamp.slice(0, 10),
    endDate: bars.at(-1).timestamp.slice(0, 10), startingCash: 10000
  }).id;
  const experimentService = createExperimentService({
    queryAll, queryOne, runSQL, write, backtestService, autoStart, ...experimentOptions
  });
  return { database, queryAll, queryOne, runSQL, write, bars, backtestService, experimentService, queries, marketDataSnapshotId };
}

function sweepInput(marketDataSnapshotId, overrides = {}) {
  return {
    type: 'parameter-sweep',
    strategyId: 'sma-crossover',
    strategyVersion: 1,
    marketDataSnapshotId,
    startingCash: 10000,
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5, 8] },
    objective: 'total-return',
    ...overrides
  };
}

test('durable worker completes an experiment with progress, child evaluations, report, comparison, and reproduction', async () => {
  const h = await harness();
  try {
    const preview = h.experimentService.previewExperiment(sweepInput(h.marketDataSnapshotId));
    assert.equal(preview.workload.candidateCount, 4);
    assert.equal(preview.workload.totalEvaluations, 5);
    const created = h.experimentService.createExperiment(sweepInput(h.marketDataSnapshotId));
    assert.equal(created.state, 'queued');
    const completed = await h.experimentService.waitForExperiment(created.id);
    assert.equal(completed.state, 'completed');
    assert.equal(completed.progress.percentage, 100);
    assert.equal(completed.progress.completedEvaluations, 5);
    assert.equal(completed.result.leaderboard.length, 4);
    assert.equal(completed.summary.contract, 'TradingLabExperimentSummary');
    assert.deepEqual(completed.summary.selectedParameters, completed.result.selected.parameters);
    assert.equal(completed.summary.metrics.totalReturn, completed.result.selected.metrics.totalReturn);
    const status = h.experimentService.getExperimentStatus(created.id);
    assert.equal(status.summary.benchmarkVerdict, completed.summary.benchmarkVerdict);
    assert.equal(h.experimentService.listExperiments().find(item => item.id === created.id).summary.warningCount, completed.summary.warningCount);
    const page = h.experimentService.listEvaluationSummaries(created.id, { page: 1, limit: 3 });
    assert.equal(page.items.length, 3);
    assert.equal(page.total, 5);
    assert.equal(page.hasNext, true);
    assert.equal(page.items.every(item => item.data.parentSnapshotHash === completed.spec.marketData.hash), true);
    const evaluation = h.experimentService.getEvaluation(created.id, 'eval_00001');
    assert.equal(evaluation.sequence, 1);
    assert.equal(evaluation.evidenceRetention, 'compact');
    assert.equal(evaluation.histories, undefined);
    const stressEvaluation = h.queryOne(
      "SELECT result_json FROM experiment_evaluations WHERE experiment_id = ? AND role = 'selected-stress'",
      [created.id]
    );
    assert.ok(JSON.parse(stressEvaluation.result_json).histories);
    const report = h.experimentService.getExperimentReport(created.id);
    assert.equal(report.evaluationCount, 5);
    assert.match(report.markdown, /Dataset hash/);
    assert.match(report.markdown, /Robustness warnings/);

    const reproduced = h.experimentService.reproduceExperiment(created.id);
    const reproducedDone = await h.experimentService.waitForExperiment(reproduced.id);
    assert.equal(reproducedDone.reproductionOf, created.id);
    assert.deepEqual(reproducedDone.result.leaderboard, completed.result.leaderboard);
    assert.equal(reproducedDone.spec.marketData.hash, completed.spec.marketData.hash);
    const comparison = h.experimentService.compareExperiments([created.id, reproduced.id]);
    assert.equal(comparison.experiments.length, 2);
    assert.equal(comparison.experiments[1].differencesFromBaseline.totalReturn, 0);
  } finally {
    await h.experimentService.stop();
    h.database.close();
  }
});

test('durable service previews, runs, summarizes, and reports a named-universe panel experiment', async () => {
  const h = await harness({ count: 1512, autoStart: false });
  let panelService;
  try {
    await h.experimentService.stop();
    const categories = [
      'us-equity',
      'international-equity',
      'government-inflation-bonds',
      'core-credit-bonds',
      'real-assets'
    ];
    const members = [];
    for (let index = 0; index < 15; index += 1) {
      const symbol = `P${String(index + 1).padStart(2, '0')}`;
      const bars = h.bars.map((bar, barIndex) => ({
        ...bar,
        symbol,
        close: bar.close * (1 + index * 0.002),
        open: bar.open * (1 + index * 0.002),
        high: bar.high * (1 + index * 0.002),
        low: bar.low * (1 + index * 0.002),
        volume: bar.volume + barIndex + index
      }));
      const snapshot = h.backtestService.persistMarketDataSnapshot(bars, {
        symbol,
        timeframe: '1d'
      });
      members.push({
        ordinal: index,
        symbol,
        name: symbol,
        category: categories[Math.floor(index / 3)],
        role: 'member',
        datasetId: `ds_${symbol}`,
        revisionId: `rev_${symbol}`,
        snapshotId: snapshot.id,
        snapshotHash: snapshot.hash,
        timeframe: '1d',
        provider: { id: 'fixture', kind: 'real-provider' },
        adjustmentStatus: 'provider-adjusted'
      });
    }
    const universe = {
      contract: 'UniverseSnapshot',
      version: 1,
      id: 'usnap_panel_fixture',
      hash: 'f'.repeat(64),
      definition: {
        id: 'panel-fixture-v1',
        hash: 'e'.repeat(64),
        name: 'Panel fixture'
      },
      provider: { id: 'fixture', kind: 'real-provider', adjustmentStatus: 'provider-adjusted' },
      timeframe: '1d',
      requestedRange: {
        startDate: h.bars[0].timestamp.slice(0, 10),
        endDate: h.bars.at(-1).timestamp.slice(0, 10)
      },
      members,
      supportSeries: []
    };
    const universeService = {
      getSnapshot: id => {
        assert.equal(id, universe.id);
        return universe;
      },
      verifySnapshot: () => ({ matches: true })
    };
    panelService = createExperimentService({
      queryAll: h.queryAll,
      queryOne: h.queryOne,
      runSQL: h.runSQL,
      write: h.write,
      backtestService: h.backtestService,
      universeService,
      autoStart: true
    });
    const input = {
      type: 'panel-walk-forward',
      strategyId: 'sma-crossover',
      strategyVersion: 1,
      universeSnapshotId: universe.id,
      hypothesis: 'One setting should generalize across the five represented asset categories.',
      decisionRule: 'Proceed only with positive locked category-balanced excess and broad benchmark wins.',
      searchSpace: { fastPeriod: [10], slowPeriod: [30] },
      executionProfiles: { selection: 'baseline', stress: 'baseline' }
    };
    const preview = panelService.previewExperiment(input);
    assert.equal(preview.spec.contract, 'PanelWalkForwardSpec');
    assert.equal(preview.workload.memberCount, 15);
    assert.equal(preview.workload.foldCount, 1);
    const created = panelService.createExperiment({ ...input, expectedSpecHash: preview.spec.hash });
    const completed = await panelService.waitForExperiment(created.id, {
      timeoutMs: 30_000,
      intervalMs: 10
    });
    assert.equal(completed.state, 'completed');
    assert.equal(completed.summary.contract, 'TradingLabPanelExperimentSummary');
    assert.equal(completed.summary.panel.memberCount, 15);
    assert.equal(completed.result.evaluationCount, 45);
    const page = panelService.listEvaluationSummaries(completed.id, { limit: 5 });
    assert.equal(page.items.length, 5);
    assert.equal(page.items.every(item => item.symbol && item.category), true);
    const report = panelService.getExperimentReport(completed.id);
    assert.equal(report.contract, 'PanelExperimentReport');
    assert.match(report.markdown, /not portfolio returns/i);
    assert.match(report.html, /<!doctype html>/i);
    const comparison = panelService.compareExperiments([completed.id, completed.id]);
    assert.equal(comparison.experiments[0].dataHash, completed.spec.universe.hash);
    assert.equal(comparison.experiments[1].differencesFromBaseline.categoryBalancedMedianExcessReturn, 0);
  } finally {
    await panelService?.stop();
    h.database.close();
  }
});

test('queued and actively running experiments can be cancelled durably between evaluations', async () => {
  const queuedHarness = await harness({ autoStart: false });
  try {
    const queued = queuedHarness.experimentService.createExperiment(sweepInput(queuedHarness.marketDataSnapshotId));
    const cancelled = queuedHarness.experimentService.cancelExperiment(queued.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.ok(cancelled.timestamps.completedAt);
  } finally {
    await queuedHarness.experimentService.stop();
    queuedHarness.database.close();
  }

  const runningHarness = await harness({ count: 250 });
  try {
    const values = Array.from({ length: 10 }, (_, index) => index + 2);
    const slow = Array.from({ length: 10 }, (_, index) => index + 20);
    const created = runningHarness.experimentService.createExperiment(sweepInput(runningHarness.marketDataSnapshotId, {
      searchSpace: { fastPeriod: values, slowPeriod: slow }
    }));
    let current;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      current = runningHarness.experimentService.getExperiment(created.id, { includeResult: false });
      if (current.state === 'running') break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(current.state, 'running');
    runningHarness.experimentService.cancelExperiment(created.id);
    const cancelled = await runningHarness.experimentService.waitForExperiment(created.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.ok(cancelled.progress.completedEvaluations < cancelled.progress.totalEvaluations);
    assert.ok(cancelled.timestamps.cancelRequestedAt);
  } finally {
    await runningHarness.experimentService.stop();
    runningHarness.database.close();
  }
});

test('a second service instance can durably cancel work owned by another worker lease', async () => {
  const h = await harness({
    count: 500,
    experimentOptions: {
      workerId: 'primary-worker',
      leaseDurationMs: 500,
      heartbeatIntervalMs: 10
    }
  });
  let controller;
  try {
    const values = Array.from({ length: 10 }, (_, index) => index + 2);
    const slow = Array.from({ length: 10 }, (_, index) => index + 30);
    const created = h.experimentService.createExperiment(sweepInput(h.marketDataSnapshotId, {
      searchSpace: { fastPeriod: values, slowPeriod: slow }
    }));
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (h.experimentService.getExperimentStatus(created.id).state === 'running') break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    controller = createExperimentService({
      queryAll: h.queryAll,
      queryOne: h.queryOne,
      runSQL: h.runSQL,
      write: h.write,
      backtestService: h.backtestService,
      autoStart: false,
      workerId: 'controller-worker',
      leaseDurationMs: 500,
      heartbeatIntervalMs: 10
    });
    const requested = controller.cancelExperiment(created.id);
    assert.equal(requested.state, 'cancelling');
    const cancelled = await h.experimentService.waitForExperiment(created.id, {
      timeoutMs: 5_000,
      intervalMs: 5
    });
    assert.equal(cancelled.state, 'cancelled');
    assert.ok(cancelled.timestamps.cancelRequestedAt);
    assert.equal(cancelled.lease, null);
  } finally {
    await controller?.stop();
    await h.experimentService.stop();
    h.database.close();
  }
});

test('worker failures are structured and interrupted work is safely requeued on restart', async () => {
  const h = await harness({ autoStart: false });
  try {
    const created = h.experimentService.createExperiment(sweepInput(h.marketDataSnapshotId));
    h.runSQL("UPDATE experiment_specs SET strategy_ast_json = '{\"contract\":\"Broken\"}' WHERE id = ?", [created.specId]);
    await h.experimentService.stop();
    const failingService = createExperimentService({
      queryAll: h.queryAll, queryOne: h.queryOne, runSQL: h.runSQL, write: h.write,
      backtestService: h.backtestService, autoStart: true
    });
    const failed = await failingService.waitForExperiment(created.id);
    assert.equal(failed.state, 'failed');
    assert.ok(failed.failure.code);
    assert.match(failed.failure.message, /compiled|strategy|required/i);
    await failingService.stop();

    const recoveryHarness = await harness({ autoStart: false });
    try {
      const interrupted = recoveryHarness.experimentService.createExperiment(sweepInput(recoveryHarness.marketDataSnapshotId));
      recoveryHarness.runSQL("UPDATE experiments SET state = 'running', completed_evaluations = 2, progress_percentage = 40 WHERE id = ?", [interrupted.id]);
      recoveryHarness.runSQL(`INSERT INTO experiment_evaluations (
        id, experiment_id, sequence, role, parameters_json, execution_profile_json,
        data_json, metrics_json, warnings_json, result_json, created_at
      ) VALUES (?, ?, 1, 'training-candidate', '{}', '{}', '{}', '{}', '[]', '{}', ?)` , [`${interrupted.id}_eval_00001`, interrupted.id, new Date().toISOString()]);
      await recoveryHarness.experimentService.stop();
      const recoveredService = createExperimentService({
        queryAll: recoveryHarness.queryAll, queryOne: recoveryHarness.queryOne,
        runSQL: recoveryHarness.runSQL, write: recoveryHarness.write,
        backtestService: recoveryHarness.backtestService, autoStart: false
      });
      const recovered = recoveredService.getExperiment(interrupted.id, { includeResult: false });
      assert.equal(recovered.state, 'queued');
      assert.equal(recovered.progress.completedEvaluations, 0);
      assert.equal(recovered.progress.percentage, 0);
      assert.equal(recovered.recoveryCount, 1);
      assert.equal(recoveredService.listEvaluationSummaries(interrupted.id).total, 0);
      await recoveredService.stop();
    } finally {
      recoveryHarness.database.close();
    }
  } finally {
    h.database.close();
  }
});

test('status polling and evaluation pages stay bounded for one thousand large child evaluations', async () => {
  const h = await harness({ autoStart: false });
  try {
    const created = h.experimentService.createExperiment(sweepInput(h.marketDataSnapshotId));
    const insert = h.database.prepare(`INSERT INTO experiment_evaluations (
      id, experiment_id, sequence, role, fold, candidate_index,
      parameters_json, execution_profile_json, data_json, metrics_json,
      warnings_json, result_json, created_at
    ) VALUES (?, ?, ?, 'training-candidate', ?, ?, ?, '{}', '{}', ?, '[]', ?, ?)`);
    try {
      for (let index = 1; index <= 1000; index += 1) {
        insert.run([
          `${created.id}_eval_${String(index).padStart(5, '0')}`,
          created.id,
          index,
          Math.ceil(index / 50),
          index % 50,
          JSON.stringify({ fastPeriod: index % 20 + 2, slowPeriod: index % 20 + 30 }),
          JSON.stringify({ totalReturn: index / 10000, maximumDrawdown: 0.1 }),
          JSON.stringify({ id: `eval_${String(index).padStart(5, '0')}`, fills: Array(50).fill({ price: 100 }), histories: { equity: Array(100).fill({ equity: 10000 }) } }),
          new Date().toISOString()
        ]);
      }
    } finally { insert.free(); }
    h.runSQL('UPDATE experiments SET total_evaluations = 1000, completed_evaluations = 1000, progress_percentage = 100 WHERE id = ?', [created.id]);
    const queryStart = h.queries.length;
    const status = h.experimentService.getExperimentStatus(created.id);
    const page = h.experimentService.listEvaluationSummaries(created.id, { page: 40, limit: 25 });
    const boundedQueries = h.queries.slice(queryStart);
    assert.equal(status.progress.totalEvaluations, 1000);
    assert.equal(Object.hasOwn(status, 'result'), false);
    assert.equal(JSON.stringify(status).length < 2000, true);
    assert.equal(page.items.length, 25);
    assert.equal(page.total, 1000);
    assert.equal(page.items.every(item => !Object.hasOwn(item, 'fills') && !Object.hasOwn(item, 'histories')), true);
    assert.equal(JSON.stringify(page).length < 25000, true);
    assert.equal(boundedQueries.some(sql => /SELECT \*/i.test(sql) || /result_json/i.test(sql)), false);
  } finally {
    await h.experimentService.stop();
    h.database.close();
  }
});
