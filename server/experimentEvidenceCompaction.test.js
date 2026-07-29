'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const initSqlJs = require('sql.js');
const {
  EXPERIMENT_EVIDENCE_COMPACTION_MARKER,
  compactLegacyExperimentEvidence
} = require('./experimentEvidenceCompaction');

async function harness() {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`
    CREATE TABLE app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE experiment_evaluations (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      result_json TEXT NOT NULL
    );
  `);
  const queryAll = (sql, params = []) => {
    const statement = database.prepare(sql);
    try {
      statement.bind(params);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally {
      statement.free();
    }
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
  return { database, queryAll, queryOne, runSQL, write };
}

function evidence(id, role) {
  return {
    contract: 'ExperimentEvaluation',
    version: 1,
    id,
    sequence: Number(id.replace(/\D/g, '')) || 1,
    role,
    fold: 1,
    candidateIndex: 0,
    symbol: 'SPY',
    category: 'us-equity',
    parameters: { fastPeriod: 10, slowPeriod: 30 },
    executionProfile: { id: 'baseline' },
    data: {
      snapshotId: 'mds_fixture',
      parentSnapshotHash: 'a'.repeat(64),
      rangeHash: 'b'.repeat(64)
    },
    objectiveMetric: 'excessReturn',
    objectiveValue: 0.01,
    metrics: {
      totalReturn: 0.02,
      buyAndHoldReturn: 0.01,
      excessReturn: 0.01,
      maximumDrawdown: 0.03,
      sharpeRatio: 0.5
    },
    warnings: [{ code: 'FIXTURE_WARNING', message: 'Fixture warning' }],
    benchmark: { totalReturn: 0.01 },
    benchmarkVerdict: 'beat',
    evidenceHash: 'c'.repeat(64),
    evidence: { immutable: true },
    fills: Array.from({ length: 20 }, (_, index) => ({ index, note: 'x'.repeat(50) })),
    roundTrips: Array.from({ length: 20 }, (_, index) => ({ index, pnl: index })),
    histories: {
      equity: Array.from({ length: 100 }, (_, index) => ({
        timestamp: `2020-01-${String(index + 1).padStart(2, '0')}`,
        equity: 10_000 + index
      }))
    }
  };
}

function insert(h, id, role, value = evidence(id, role)) {
  h.runSQL(
    'INSERT INTO experiment_evaluations (id, role, result_json) VALUES (?, ?, ?)',
    [id, role, JSON.stringify(value)]
  );
}

test('one-time compaction removes only reproducible candidate payloads and preserves evidence', async () => {
  const h = await harness();
  try {
    insert(h, 'eval_1', 'training-candidate');
    insert(h, 'eval_2', 'sweep-candidate');
    insert(h, 'eval_3', 'panel-training-member');
    for (const [id, role] of [
      ['eval_4', 'selected-stress'],
      ['eval_5', 'validation-selected'],
      ['eval_6', 'validation-stress'],
      ['eval_7', 'locked-test'],
      ['eval_8', 'locked-test-stress'],
      ['eval_9', 'panel-validation-member'],
      ['eval_10', 'panel-locked-test-stress-member']
    ]) {
      insert(h, id, role);
    }
    const retainedBefore = new Map(
      h.queryAll("SELECT id, result_json FROM experiment_evaluations WHERE role NOT IN ('training-candidate', 'sweep-candidate', 'panel-training-member')")
        .map(row => [row.id, row.result_json])
    );

    const result = compactLegacyExperimentEvidence(h);
    assert.equal(result.state, 'applied');
    assert.equal(result.compactedRows, 3);
    assert.equal(result.before.rowCount, 10);
    assert.equal(result.after.rowCount, 10);
    assert.ok(result.reclaimedBytes > 0);
    assert.ok(result.after.totalBytes < result.before.totalBytes);

    const compacted = JSON.parse(
      h.queryOne('SELECT result_json FROM experiment_evaluations WHERE id = ?', ['eval_1']).result_json
    );
    for (const field of [
      'contract', 'version', 'id', 'sequence', 'role', 'fold', 'candidateIndex',
      'symbol', 'category', 'parameters', 'executionProfile', 'data',
      'objectiveMetric', 'objectiveValue', 'metrics', 'warnings', 'benchmark',
      'benchmarkVerdict', 'evidenceHash', 'evidence'
    ]) {
      assert.deepEqual(compacted[field], evidence('eval_1', 'training-candidate')[field]);
    }
    assert.equal(compacted.evidenceRetention, 'compact');
    assert.equal('fills' in compacted, false);
    assert.equal('roundTrips' in compacted, false);
    assert.equal('histories' in compacted, false);

    for (const [id, resultJson] of retainedBefore) {
      assert.equal(
        h.queryOne('SELECT result_json FROM experiment_evaluations WHERE id = ?', [id]).result_json,
        resultJson,
        `${id} retained evidence must stay byte-for-byte identical`
      );
    }
    assert.equal(
      h.queryOne('SELECT value FROM app_metadata WHERE key = ?', [
        EXPERIMENT_EVIDENCE_COMPACTION_MARKER
      ]).value,
      '1'
    );

    const repeated = compactLegacyExperimentEvidence(h);
    assert.equal(repeated.state, 'already-applied');
    assert.equal(repeated.compactedRows, 0);
    assert.equal(repeated.before.totalBytes, repeated.after.totalBytes);
    assert.equal(repeated.reclaimedBytes, 0);
  } finally {
    h.database.close();
  }
});

test('corrupted candidate evidence aborts without changing rows or writing the marker', async () => {
  const h = await harness();
  try {
    insert(h, 'eval_valid', 'training-candidate');
    h.runSQL(
      'INSERT INTO experiment_evaluations (id, role, result_json) VALUES (?, ?, ?)',
      ['eval_corrupt', 'sweep-candidate', '{invalid']
    );
    const before = h.queryAll(
      'SELECT id, result_json FROM experiment_evaluations ORDER BY id'
    );
    assert.throws(
      () => compactLegacyExperimentEvidence(h),
      error => error.code === 'EXPERIMENT_EVIDENCE_COMPACTION_CORRUPTED'
    );
    assert.deepEqual(
      h.queryAll('SELECT id, result_json FROM experiment_evaluations ORDER BY id'),
      before
    );
    assert.equal(
      h.queryOne('SELECT value FROM app_metadata WHERE key = ?', [
        EXPERIMENT_EVIDENCE_COMPACTION_MARKER
      ]),
      null
    );
  } finally {
    h.database.close();
  }
});
