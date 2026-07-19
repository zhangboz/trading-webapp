'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const initSqlJs = require('sql.js');
const { applyBacktestSchema, tableColumns } = require('./backtestSchema');

test('backtest migration preserves legacy daily cache rows and is repeatable', async () => {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`
    CREATE TABLE price_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume REAL,
      source TEXT DEFAULT 'tiingo',
      UNIQUE(symbol, date, source)
    );
    INSERT INTO price_cache (symbol, date, open, high, low, close, volume, source)
    VALUES ('AAPL', '2024-01-02', 100, 102, 99, 101, 1000, 'legacy-cache');
  `);

  applyBacktestSchema(database);
  applyBacktestSchema(database);
  database.run(`
    INSERT INTO price_cache (
      symbol, date, timestamp, timeframe, open, high, low, close, volume, source, provenance
    ) VALUES
      ('AAPL', '2024-01-02T14:30:00.000Z', '2024-01-02T14:30:00.000Z', '1m', 101, 102, 100, 101.5, 50, 'minute-fixture', '{}'),
      ('AAPL', '2024-01-02T14:31:00.000Z', '2024-01-02T14:31:00.000Z', '1m', 101.5, 103, 101, 102, 60, 'minute-fixture', '{}');
  `);
  applyBacktestSchema(database);

  const columns = tableColumns(database, 'price_cache');
  assert.equal(columns.has('timestamp'), true);
  assert.equal(columns.has('timeframe'), true);
  assert.equal(columns.has('provenance'), true);
  const result = database.exec(`
    SELECT symbol, date, timestamp, timeframe, source, close, provenance
    FROM price_cache
    WHERE timeframe = '1d'
  `)[0];
  const row = Object.fromEntries(result.columns.map((column, index) => [column, result.values[0][index]]));
  assert.equal(row.symbol, 'AAPL');
  assert.equal(row.date, '2024-01-02');
  assert.equal(row.timestamp, '2024-01-02T00:00:00.000Z');
  assert.equal(row.timeframe, '1d');
  assert.equal(row.source, 'legacy-cache');
  assert.equal(row.close, 101);
  assert.equal(JSON.parse(row.provenance).migration, 'backtesting-foundation-v1');
  assert.equal(database.exec("SELECT COUNT(*) FROM price_cache WHERE timeframe = '1m'")[0].values[0][0], 2);
  const minuteProvenance = JSON.parse(database.exec("SELECT provenance FROM price_cache WHERE timeframe = '1m' LIMIT 1")[0].values[0][0]);
  assert.equal(minuteProvenance.normalizedFrom, 'unattributed-non-daily-bar');
  assert.notEqual(minuteProvenance.normalizedFrom, 'legacy-daily-cache');
  assert.equal(database.exec('SELECT COUNT(*) FROM strategy_definitions')[0].values[0][0], 2);
  assert.equal(tableColumns(database, 'backtest_runs').has('strategy_source_text'), true);
  assert.equal(tableColumns(database, 'backtest_runs').has('market_data_snapshot_id'), true);
  assert.equal(tableColumns(database, 'backtest_runs').has('market_data_hash'), true);
  assert.equal(database.exec("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'strategy_versions'")[0].values[0][0], 1);
  assert.equal(database.exec("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'market_data_snapshots'")[0].values[0][0], 1);
  assert.equal(database.exec("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'experiments'")[0].values[0][0], 1);
  assert.equal(database.exec("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'experiment_evaluations'")[0].values[0][0], 1);
  database.close();
});
