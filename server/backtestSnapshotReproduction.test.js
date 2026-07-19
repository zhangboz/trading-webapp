'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const initSqlJs = require('sql.js');
const { applyBacktestSchema } = require('./backtestSchema');
const { createBacktestService } = require('./backtestService');

function fixtureBars(multiplier = 1) {
  return [10, 9, 8, 12, 13, 7, 6].map((close, index) => ({
    contract: 'MarketBar',
    version: 1,
    symbol: 'TEST',
    timestamp: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    timeframe: '1d',
    open: close * multiplier,
    high: close * multiplier + 1,
    low: close * multiplier - 1,
    close: close * multiplier,
    volume: 1000 + index,
    source: 'MUTABLE_FIXTURE',
    provenance: { fixtureVersion: multiplier }
  }));
}

test('reproduction uses immutable stored bars after cache mutation and snapshots deduplicate', async () => {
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
    } finally {
      statement.free();
    }
  };
  const queryOne = (sql, params = []) => queryAll(sql, params)[0] || null;
  let currentBars = fixtureBars();
  const service = createBacktestService({
    queryAll,
    queryOne,
    runSQL: (sql, params = []) => database.run(sql, params),
    write: work => work(),
    loadMarketBars: () => currentBars.map(item => ({ ...item, provenance: { ...item.provenance } })),
    now: () => new Date('2026-07-18T12:00:00.000Z')
  });
  const input = {
    strategyId: 'sma-crossover', strategyVersion: 1,
    parameters: { fastPeriod: 2, slowPeriod: 3 },
    symbol: 'TEST', timeframe: '1d', startDate: '2026-01-01', endDate: '2026-01-07', startingCash: 10000
  };
  const selectedSnapshot = service.resolveMarketDataSnapshot(input);
  input.marketDataSnapshotId = selectedSnapshot.id;
  const first = service.runSavedStrategy(input);
  const duplicate = service.runSavedStrategy(input);
  assert.equal(first.state, 'completed');
  assert.equal(duplicate.data.snapshot.id, first.data.snapshot.id);
  assert.equal(queryOne('SELECT COUNT(*) AS count FROM market_data_snapshots').count, 1);

  currentBars = fixtureBars(10);
  const verification = service.verifyMarketDataSnapshot(first.data.snapshot.id);
  assert.equal(verification.matches, false);
  assert.equal(verification.counts.changed, 7);

  const reproduced = service.reproduceRun(first.id);
  assert.equal(reproduced.state, 'completed');
  assert.equal(reproduced.data.snapshot.hash, first.data.snapshot.hash);
  assert.equal(reproduced.report.reproductionOf, first.id);
  assert.deepEqual(reproduced.metrics, first.metrics);
  assert.deepEqual(reproduced.report.fills, first.report.fills);
  assert.deepEqual(reproduced.report.histories, first.report.histories);
  assert.equal(queryOne('SELECT COUNT(*) AS count FROM market_data_snapshots').count, 1);
  database.close();
});
