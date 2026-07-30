'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArguments } = require('./backtest-cli');

test('CLI accepts required experiment fields and JSON strategy parameters', () => {
  const parsed = parseArguments([
    '--strategy', 'sma-crossover',
    '--snapshot-id', 'mds_fixture',
    '--symbol', 'AAPL',
    '--from', '2025-01-01',
    '--to', '2025-12-31',
    '--starting-cash', '10000',
    '--parameters', '{"fastPeriod":10,"slowPeriod":30}'
  ]);
  assert.equal(parsed.strategy.id, 'sma-crossover');
  assert.equal(parsed.marketDataSnapshotId, 'mds_fixture');
  assert.deepEqual(parsed.strategy.parameters, { fastPeriod: 10, slowPeriod: 30 });
  assert.equal(parsed.symbol, 'AAPL');
  assert.equal(parsed.startDate, '2025-01-01');
  assert.equal(parsed.endDate, '2025-12-31');
  assert.equal(parsed.startingCash, '10000');
});

test('CLI convenience period flags override JSON and unknown options fail', () => {
  const parsed = parseArguments([
    '--strategy', 'sma-crossover',
    '--symbol', 'AAPL',
    '--from', '2025-01-01',
    '--to', '2025-12-31',
    '--parameters', '{"fastPeriod":5,"slowPeriod":20}',
    '--fast-period', '10',
    '--slow-period', '30'
  ]);
  assert.deepEqual(parsed.strategy.parameters, { fastPeriod: '10', slowPeriod: '30' });
  assert.throws(() => parseArguments(['--mystery', 'value']), /Unknown option/);
});
