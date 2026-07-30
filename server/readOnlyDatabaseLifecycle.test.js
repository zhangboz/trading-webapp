'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EXAMPLES } = require('./strategyExamples');

test('read-only database lifecycle never creates or changes the database and rejects service writes', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-read-only-'));
  const databasePath = path.join(directory, 'research.db');
  const previousDatabasePath = process.env.TRADING_DB_PATH;
  const previousScheduler = process.env.TIINGO_SCHEDULER_ENABLED;
  process.env.TRADING_DB_PATH = databasePath;
  process.env.TIINGO_SCHEDULER_ENABLED = 'false';
  const server = require('./index');
  const draftSource = EXAMPLES[0].source
    .replace('strategy sma-crossover version 1', 'strategy read-only-copy version 1');

  const assertReadOnlyWriteRejected = () => {
    assert.throws(
      () => server.getBacktestService().createStrategyVersion({ source: draftSource }),
      error => {
        assert.equal(error.apiCode, 'DATABASE_READ_ONLY');
        assert.equal(error.status, 409);
        return true;
      }
    );
  };

  try {
    await server.initDB({ silent: true, readOnly: true });
    assert.equal(fs.existsSync(databasePath), false);
    assert.deepEqual(server.getBacktestService().listStrategies(), []);
    assertReadOnlyWriteRejected();
    await server.closeDatabase();
    assert.equal(fs.existsSync(databasePath), false);

    await server.initDB({ silent: true });
    assert.ok(server.getBacktestService().listStrategies().length > 0);
    await server.closeDatabase();

    const originalBytes = fs.readFileSync(databasePath);
    const originalModifiedTime = fs.statSync(databasePath).mtimeMs;

    await server.initDB({ silent: true, readOnly: true });
    assert.ok(server.getBacktestService().listStrategies().length > 0);
    assertReadOnlyWriteRejected();
    await server.closeDatabase();

    assert.deepEqual(fs.readFileSync(databasePath), originalBytes);
    assert.equal(fs.statSync(databasePath).mtimeMs, originalModifiedTime);
  } finally {
    await server.closeDatabase();
    if (previousDatabasePath === undefined) delete process.env.TRADING_DB_PATH;
    else process.env.TRADING_DB_PATH = previousDatabasePath;
    if (previousScheduler === undefined) delete process.env.TIINGO_SCHEDULER_ENABLED;
    else process.env.TIINGO_SCHEDULER_ENABLED = previousScheduler;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
