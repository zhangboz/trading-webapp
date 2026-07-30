'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(__dirname, 'lab-cli.js');

function invoke(args, { environment = {}, json = true } = {}) {
  const child = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      TIINGO_API_KEY: '',
      FINNHUB_API_KEY: '',
      ADMIN_TOKEN: '',
      TIINGO_SCHEDULER_ENABLED: 'false',
      ...environment
    },
    timeout: 120000
  });
  assert.equal(child.signal, null, child.stderr || 'CLI subprocess timed out');
  if (!json) return child;
  const stdout = child.stdout.trim();
  assert.ok(stdout, `expected JSON stdout; stderr=${child.stderr}`);
  assert.equal(stdout.split(/\r?\n/).length, 1, 'default stdout must contain exactly one line');
  return {
    child,
    envelope: JSON.parse(stdout)
  };
}

test('root discovery is side-effect-free and never prints credential values', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-lab-discovery-'));
  const databasePath = path.join(directory, 'does-not-exist.db');
  const sentinel = 'SHOULD_NOT_APPEAR_IN_OUTPUT_81729';
  try {
    for (const args of [
      ['help', '--db', databasePath],
      ['manifest', '--db', databasePath],
      ['version', '--db', databasePath],
      ['doctor', '--db', databasePath]
    ]) {
      const { child, envelope } = invoke(args, {
        environment: {
          TIINGO_API_KEY: sentinel,
          ADMIN_TOKEN: `${sentinel}_ADMIN`
        }
      });
      assert.equal(child.status, 0, child.stderr);
      assert.equal(envelope.contract, 'TradingLabCliResponse');
      assert.equal(child.stdout.includes(sentinel), false);
      assert.equal(fs.existsSync(databasePath), false);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('unknown, duplicate, constrained, and ungated network input fails before database creation', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-lab-preflight-'));
  try {
    const cases = [
      {
        args: ['backtest', 'list', '--mystery', '--db', path.join(directory, 'unknown.db')],
        code: 'CLI_USAGE_ERROR',
        database: path.join(directory, 'unknown.db')
      },
      {
        args: ['backtest', 'show', '--run-id', 'one', '--run-id', 'two', '--db', path.join(directory, 'duplicate.db')],
        code: 'CLI_USAGE_ERROR',
        database: path.join(directory, 'duplicate.db')
      },
      {
        args: ['strategy', 'validate', '--source', 'one', '--source-file', 'two', '--db', path.join(directory, 'constraint.db')],
        code: 'CLI_CONSTRAINT_VIOLATION',
        database: path.join(directory, 'constraint.db')
      },
      {
        args: [
          'dataset',
          'tiingo-ingest',
          '--symbol',
          'SPY',
          '--yes',
          '--db',
          path.join(directory, 'network.db')
        ],
        code: 'CLI_NETWORK_OPT_IN_REQUIRED',
        database: path.join(directory, 'network.db')
      }
    ];
    for (const item of cases) {
      const { child, envelope } = invoke(item.args);
      assert.equal(child.status, 1);
      assert.equal(envelope.contract, 'TradingLabCliError');
      assert.equal(envelope.error.code, item.code);
      assert.equal(fs.existsSync(item.database), false);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('every resource family works through JSON subprocesses on one isolated database', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-lab-families-'));
  const databasePath = path.join(directory, 'research.db');
  const db = ['--db', databasePath];
  try {
    const bootstrap = invoke(['bootstrap', ...db, '--yes']);
    assert.equal(bootstrap.child.status, 0, bootstrap.child.stderr);
    assert.equal(bootstrap.envelope.data.networkCalls, 0);

    const resolution = invoke([
      'dataset',
      'resolve',
      '--symbol',
      'AAPL',
      '--timeframe',
      '1d',
      '--source-kind',
      'demo',
      ...db
    ]);
    assert.equal(resolution.child.status, 0, resolution.child.stderr);
    const datasetId = resolution.envelope.data.resolution.datasetId;

    const strategies = invoke(['strategy', 'list', ...db]);
    assert.equal(strategies.child.status, 0, strategies.child.stderr);
    assert.ok(strategies.envelope.data.strategies.some(item => item.id === 'sma-crossover'));

    const backtest = invoke([
      'backtest',
      'run',
      '--strategy',
      'sma-crossover',
      '--version',
      'latest',
      '--dataset-id',
      datasetId,
      '--set',
      'fastPeriod=10',
      '--set',
      'slowPeriod=30',
      '--starting-cash',
      '10000',
      ...db,
      '--yes'
    ]);
    assert.equal(backtest.child.status, 0, backtest.child.stderr);
    assert.equal(backtest.envelope.data.run.state, 'completed');
    assert.equal(backtest.envelope.data.run.identity.dataset.provenance.category, 'synthetic-demo');

    const experiment = invoke([
      'experiment',
      'preview',
      '--strategy',
      'sma-crossover',
      '--dataset-id',
      datasetId,
      '--type',
      'parameter-sweep',
      '--grid',
      'fastPeriod=10,15',
      '--grid',
      'slowPeriod=30',
      ...db
    ]);
    assert.equal(experiment.child.status, 0, experiment.child.stderr);
    assert.equal(experiment.envelope.data.preview.spec.workload.candidateCount, 2);

    const portfolio = invoke(['portfolio', 'list', ...db]);
    assert.equal(portfolio.child.status, 0, portfolio.child.stderr);
    assert.equal(Array.isArray(portfolio.envelope.data.runs), true);

    const example = invoke(['portfolio', 'example']);
    assert.equal(example.child.status, 0, example.child.stderr);
    assert.equal(example.envelope.data.example.contract, 'PortfolioBacktestRequest');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
