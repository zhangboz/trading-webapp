'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateBacktestInput } = require('./backtestValidation');

test('backtest validation normalizes a complete SMA request', () => {
  assert.deepEqual(validateBacktestInput({
    strategy: { id: ' SMA-CROSSOVER ', version: 1, parameters: { fastPeriod: '10', slowPeriod: '30' } },
    symbol: ' aapl ',
    startDate: '2025-01-01',
    endDate: '2025-12-31',
    timeframe: '1D',
    startingCash: '25000'
  }), {
    strategy: {
      id: 'sma-crossover',
      version: 1,
      name: 'Simple moving-average crossover',
      parameters: { fastPeriod: 10, slowPeriod: 30 }
    },
    symbol: 'AAPL',
    startDate: '2025-01-01',
    endDate: '2025-12-31',
      timeframe: '1d',
      startingCash: 25000,
      riskFreeRate: 0
  });
});

test('backtest validation rejects invalid ranges, strategies, cash, and parameters with field details', () => {
  assert.throws(() => validateBacktestInput({
    strategy: { id: 'short-everything', parameters: { fastPeriod: 30, slowPeriod: 10 } },
    symbol: '../AAPL',
    startDate: '2025-13-01',
    endDate: '2024-01-01',
    timeframe: 'tick',
    startingCash: -10
  }), error => {
    assert.equal(error.apiCode, 'INVALID_BACKTEST_INPUT');
    assert.ok(error.details.length >= 5);
    return true;
  });
});

test('buy-and-hold rejects strategy parameters and accepts a future minute timeframe', () => {
  assert.throws(() => validateBacktestInput({
    strategy: 'buy-and-hold',
    parameters: { leverage: 2 },
    symbol: 'SPY',
    startDate: '2025-01-01',
    endDate: '2025-02-01',
    startingCash: 10000
  }), /validation failed/);

  const valid = validateBacktestInput({
    strategy: 'buy-and-hold',
    symbol: 'SPY',
    startDate: '2025-01-01',
    endDate: '2025-02-01',
    timeframe: '1m',
    startingCash: 10000
  });
  assert.equal(valid.timeframe, '1m');
});
