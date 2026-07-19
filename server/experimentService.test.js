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

async function harness({ count = 70, autoStart = true } = {}) {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`CREATE TABLE price_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, date TEXT NOT NULL,
    open REAL, high REAL, low REAL, close REAL, volume REAL, source TEXT DEFAULT 'fixture',
    UNIQUE(symbol, date, source)
  )`);
  applyBacktestSchema(database);
  const queryAll = (sql, params = []) => {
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
  const experimentService = createExperimentService({
    queryAll, queryOne, runSQL, write, backtestService, autoStart
  });
  return { database, queryAll, queryOne, runSQL, write, bars, backtestService, experimentService };
}

function sweepInput(overrides = {}) {
  return {
    type: 'parameter-sweep',
    strategyId: 'sma-crossover',
    strategyVersion: 1,
    symbol: 'TEST', timeframe: '1d', startDate: '2025-01-01', endDate: '2025-12-31',
    startingCash: 10000,
    searchSpace: { fastPeriod: [2, 3], slowPeriod: [5, 8] },
    objective: 'total-return',
    ...overrides
  };
}

test('durable worker completes an experiment with progress, child evaluations, report, comparison, and reproduction', async () => {
  const h = await harness();
  try {
    const preview = h.experimentService.previewExperiment(sweepInput());
    assert.equal(preview.workload.candidateCount, 4);
    assert.equal(preview.workload.totalEvaluations, 5);
    const created = h.experimentService.createExperiment(sweepInput());
    assert.equal(created.state, 'queued');
    const completed = await h.experimentService.waitForExperiment(created.id);
    assert.equal(completed.state, 'completed');
    assert.equal(completed.progress.percentage, 100);
    assert.equal(completed.progress.completedEvaluations, 5);
    assert.equal(completed.result.leaderboard.length, 4);
    const detailed = h.experimentService.getExperiment(created.id, { includeResult: true, includeEvaluations: true });
    assert.equal(detailed.evaluations.length, 5);
    assert.equal(detailed.evaluations.every(item => item.data.parentSnapshotHash === detailed.spec.marketData.hash), true);
    const evaluation = h.experimentService.getEvaluation(created.id, 'eval_00001');
    assert.equal(evaluation.sequence, 1);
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

test('queued and actively running experiments can be cancelled durably between evaluations', async () => {
  const queuedHarness = await harness({ autoStart: false });
  try {
    const queued = queuedHarness.experimentService.createExperiment(sweepInput());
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
    const created = runningHarness.experimentService.createExperiment(sweepInput({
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

test('worker failures are structured and interrupted work is safely requeued on restart', async () => {
  const h = await harness({ autoStart: false });
  try {
    const created = h.experimentService.createExperiment(sweepInput());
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
      const interrupted = recoveryHarness.experimentService.createExperiment(sweepInput());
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
      const recovered = recoveredService.getExperiment(interrupted.id, { includeResult: false, includeEvaluations: true });
      assert.equal(recovered.state, 'queued');
      assert.equal(recovered.progress.completedEvaluations, 0);
      assert.equal(recovered.progress.percentage, 0);
      assert.equal(recovered.recoveryCount, 1);
      assert.equal(recovered.evaluations.length, 0);
      await recoveredService.stop();
    } finally {
      recoveryHarness.database.close();
    }
  } finally {
    h.database.close();
  }
});
