'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseCommand, specFrom } = require('./experiment-cli');

test('experiment CLI parser accepts agent workflows and rejects ambiguous specs', () => {
  assert.deepEqual(parseCommand(['status', '--experiment-id', 'exp_1']), {
    command: 'status', values: { 'experiment-id': 'exp_1' }
  });
  assert.deepEqual(specFrom({ spec: '{"type":"parameter-sweep"}' }), { type: 'parameter-sweep' });
  assert.throws(() => specFrom({ spec: '{}', 'spec-file': 'x.json' }), /either/);
  assert.throws(() => parseCommand(['unknown']), /Command must be/);
});

test('experiment CLI previews, runs, reports, verifies, reproduces, and compares through shared services', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'experiment-cli-'));
  const databasePath = path.join(directory, 'test.db');
  const script = path.join(__dirname, 'experiment-cli.js');
  const datasetScript = path.join(__dirname, 'dataset-cli.js');
  const env = { ...process.env, TRADING_DB_PATH: databasePath, TIINGO_API_KEY: '', TIINGO_SCHEDULER_ENABLED: 'false' };
  const invoke = args => childProcess.execFileSync(process.execPath, [script, ...args], {
    env, cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 30000
  }).trim();
  try {
    const capabilities = JSON.parse(invoke(['capabilities']));
    assert.equal(capabilities.contract, 'TradingDslCapabilityManifest');
    const datasetList = JSON.parse(childProcess.execFileSync(process.execPath, [datasetScript, 'list'], {
      env, cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 30000
    }));
    const snapshotId = datasetList.data.datasets.find(dataset => dataset.provider.kind === 'demo').currentSnapshot.id;
    const spec = JSON.stringify({
      type: 'parameter-sweep', strategyId: 'sma-crossover', strategyVersion: 1,
      marketDataSnapshotId: snapshotId,
      startingCash: 10000, searchSpace: { fastPeriod: [5, 10], slowPeriod: [20, 30] },
      objective: 'total-return'
    });
    const preview = JSON.parse(invoke(['preview', '--spec', spec]));
    assert.equal(preview.workload.candidateCount, 4);
    const completed = JSON.parse(invoke(['run', '--spec', spec]));
    assert.equal(completed.state, 'completed');
    assert.equal(completed.result.leaderboard.length, 4);
    const status = JSON.parse(invoke(['status', '--experiment-id', completed.id]));
    assert.equal(status.state, 'completed');
    assert.equal(Object.hasOwn(status, 'result'), false);
    const evaluations = JSON.parse(invoke(['evaluations', '--experiment-id', completed.id, '--page', '1', '--limit', '2']));
    assert.equal(evaluations.items.length, 2);
    assert.equal(evaluations.items.every(item => !Object.hasOwn(item, 'histories')), true);
    const report = JSON.parse(invoke(['report', '--experiment-id', completed.id]));
    assert.equal(report.report.spec.marketData.hash, completed.spec.marketData.hash);
    const verification = JSON.parse(invoke(['snapshot-verify', '--snapshot-id', completed.spec.marketData.snapshotId]));
    assert.equal(verification.matches, true);
    const evaluationRun = JSON.parse(invoke(['evaluation-reproduce', '--experiment-id', completed.id, '--evaluation-id', 'eval_00001']));
    assert.equal(evaluationRun.run.state, 'completed');
    const reproduced = JSON.parse(invoke(['reproduce', '--experiment-id', completed.id, '--wait', 'true']));
    assert.equal(reproduced.state, 'completed');
    assert.equal(reproduced.reproductionOf, completed.id);
    const comparison = JSON.parse(invoke(['compare', '--experiment-ids', JSON.stringify([completed.id, reproduced.id])]));
    assert.equal(comparison.experiments.length, 2);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
