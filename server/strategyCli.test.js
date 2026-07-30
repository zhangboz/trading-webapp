'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { EXAMPLES } = require('./strategyExamples');
const { parseCommand, parametersFrom, runInput } = require('./strategy-cli');

test('strategy CLI parser accepts commands and structured parameters', () => {
  assert.deepEqual(parseCommand(['show', '--strategy', 'sma-crossover', '--version', '1']), {
    command: 'show', values: { strategy: 'sma-crossover', version: '1' }
  });
  assert.deepEqual(parametersFrom({ parameters: '{"fastPeriod":12}' }), { fastPeriod: 12 });
  assert.deepEqual(runInput({
    strategy: 'sma-crossover', version: '1', symbol: 'AAPL', from: '2025-01-01',
    to: '2025-12-31', parameters: '{"fastPeriod":12,"slowPeriod":40}'
  }).parameters, { fastPeriod: 12, slowPeriod: 40 });
  assert.throws(() => parseCommand(['execute']), /Command must be one of/);
});

test('strategy CLI validates, saves, reloads, runs, reports, lists, and reproduces through the shared service', () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-cli-'));
  const databasePath = path.join(temporaryDirectory, 'cli.db');
  const sourcePath = path.join(temporaryDirectory, 'cli-strategy.strategy');
  const datasetScript = path.join(__dirname, 'dataset-cli.js');
  const source = EXAMPLES[0].source
    .replace('strategy sma-crossover version 1', 'strategy cli-sma version 1')
    .replace('name "Simple moving-average crossover"', 'name "CLI SMA"');
  fs.writeFileSync(sourcePath, source);

  const invoke = args => {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'strategy-cli.js'), ...args], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, TRADING_DB_PATH: databasePath, TIINGO_API_KEY: '', TIINGO_SCHEDULER_ENABLED: 'false' },
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024
    });
    assert.equal(result.status, 0, `${args.join(' ')}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    return result.stdout;
  };

  try {
    const validation = JSON.parse(invoke(['validate', '--source-file', sourcePath]));
    assert.equal(validation.ok, true);
    const saved = JSON.parse(invoke(['save', '--source-file', sourcePath]));
    assert.equal(saved.strategy.id, 'cli-sma');
    assert.equal(saved.strategy.contentHash, validation.sourceHash);
    const shown = JSON.parse(invoke(['show', '--strategy', 'cli-sma', '--version', '1']));
    assert.equal(shown.strategy.source, source);
    const list = JSON.parse(invoke(['list']));
    assert.ok(list.strategies.some(strategy => strategy.id === 'cli-sma'));
    const datasetList = childProcessResult(datasetScript, ['list'], databasePath);
    const snapshotId = datasetList.data.datasets.find(dataset => dataset.provider.kind === 'demo').currentSnapshot.id;
    const run = JSON.parse(invoke([
      'run', '--strategy', 'cli-sma', '--version', '1', '--snapshot-id', snapshotId,
      '--starting-cash', '10000',
      '--parameters', '{"fastPeriod":10,"slowPeriod":30}'
    ]));
    assert.equal(run.state, 'completed');
    assert.equal(typeof run.metrics.fillCount, 'number');
    const report = JSON.parse(invoke(['report', '--run-id', run.runId, '--format', 'json']));
    assert.equal(report.report.sourceSnapshot.contentHash, validation.sourceHash);
    assert.match(invoke(['report', '--run-id', run.runId, '--format', 'markdown']), /## Fill ledger/);
    const reproduced = JSON.parse(invoke(['reproduce', '--run-id', run.runId]));
    assert.equal(reproduced.state, 'completed');
    assert.deepEqual(reproduced.metrics, run.metrics);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

function childProcessResult(script, args, databasePath) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, TRADING_DB_PATH: databasePath, TIINGO_API_KEY: '', TIINGO_SCHEDULER_ENABLED: 'false' },
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024
  });
  assert.equal(result.status, 0, `${args.join(' ')}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return JSON.parse(result.stdout);
}
