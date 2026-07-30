'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ReferenceBacktestEngine } = require('./backtestEngine');
const { compileOrThrow } = require('./strategyLanguage');
const { getExample } = require('./strategyExamples');

function bars(closes, opens = closes) {
  return closes.map((close, index) => ({
    symbol: 'TEST',
    timestamp: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    timeframe: '1d',
    source: 'TEST',
    provenance: { fixture: true },
    open: opens[index],
    high: Math.max(opens[index], close) + 1,
    low: Math.min(opens[index], close) - 1,
    close,
    volume: 1000
  }));
}

const compiledStrategy = compileOrThrow(getExample('sma-crossover').source).compiled;
const parameters = { fastPeriod: 2, slowPeriod: 3 };

test('reference engine is exactly deterministic', () => {
  const engine = new ReferenceBacktestEngine();
  const input = { compiledStrategy, parameters, bars: bars([10, 9, 8, 12, 13, 7, 6]), startingCash: 10000 };
  assert.deepEqual(engine.run(input), engine.run(input));
});

test('completed-bar SMA signal executes only at the following bar open', () => {
  const engine = new ReferenceBacktestEngine();
  const marketBars = bars([10, 9, 8, 12, 13], [10, 9, 8, 12, 20]);
  const result = engine.run({ compiledStrategy, parameters, bars: marketBars, startingCash: 10000 });

  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].signalTimestamp, marketBars[3].timestamp);
  assert.equal(result.trades[0].executedAt, marketBars[4].timestamp);
  assert.equal(result.trades[0].price, 20);
  assert.equal(result.orders[0].executeNoEarlierThan, marketBars[4].timestamp);
});

test('reference engine applies existing application fees to buys and sells', () => {
  const engine = new ReferenceBacktestEngine();
  const marketBars = bars(
    [10, 9, 8, 12, 13, 7, 6],
    [10, 9, 8, 12, 20, 7, 5]
  );
  const result = engine.run({ compiledStrategy, parameters, bars: marketBars, startingCash: 10000 });

  assert.equal(result.trades.length, 2);
  assert.deepEqual(result.trades[0].fees, {
    commission: 4.99,
    spreadCost: 4.99,
    secFee: 0,
    total: 9.98
  });
  assert.equal(result.trades[1].fees.commission, 4.99);
  assert.equal(result.trades[1].fees.spreadCost, 1.25);
  assert.equal(result.trades[1].fees.secFee, 0.0694);
  assert.equal(result.metrics.totalFees, 16.29);
});

test('report metrics include benchmark, drawdown, win rate semantics, and full histories', () => {
  const engine = new ReferenceBacktestEngine();
  const marketBars = bars([10, 9, 8, 12, 13, 7, 6]);
  const result = engine.run({ compiledStrategy, parameters, bars: marketBars, startingCash: 10000 });

  assert.equal(typeof result.metrics.buyAndHoldReturn, 'number');
  assert.ok(result.metrics.maximumDrawdown >= 0);
  assert.equal(result.metrics.completedRoundTrips, 1);
  assert.equal(typeof result.metrics.winRate, 'number');
  assert.equal(result.histories.cash.length, marketBars.length);
  assert.equal(result.histories.positions.length, marketBars.length);
  assert.equal(result.histories.equity.length, marketBars.length);
  assert.equal(result.trades.every(trade => trade.signalTimestamp < trade.executedAt), true);
});

test('seeded SMA DSL conforms to the previous fixed SMA target-state behavior', () => {
  const marketBars = bars([10, 9, 8, 12, 13, 7, 6]);
  const closes = marketBars.map(bar => bar.close);
  const expectedSignals = [];
  let positioned = false;
  for (let index = 2; index < closes.length - 1; index += 1) {
    const fast = (closes[index] + closes[index - 1]) / 2;
    const slow = (closes[index] + closes[index - 1] + closes[index - 2]) / 3;
    if (!positioned && fast > slow) {
      expectedSignals.push({ side: 'buy', timestamp: marketBars[index].timestamp });
      positioned = true;
    } else if (positioned && fast < slow) {
      expectedSignals.push({ side: 'sell', timestamp: marketBars[index].timestamp });
      positioned = false;
    }
  }
  const result = new ReferenceBacktestEngine().run({ compiledStrategy, parameters, bars: marketBars, startingCash: 10000 });
  assert.deepEqual(result.orders.map(order => ({ side: order.side, timestamp: order.signalTimestamp })), expectedSignals);
});

test('buy-and-hold DSL next-bar entry is explicitly distinct from the first-open benchmark', () => {
  const buyAndHold = compileOrThrow(getExample('buy-and-hold').source).compiled;
  const marketBars = bars([10, 11, 12]);
  const result = new ReferenceBacktestEngine().run({ compiledStrategy: buyAndHold, bars: marketBars, startingCash: 10000 });
  assert.equal(result.benchmark.entrySemantics, 'benchmark-first-bar-open');
  assert.equal(result.benchmark.entryTimestamp, marketBars[0].timestamp);
  assert.equal(result.fills[0].signalTimestamp, marketBars[0].timestamp);
  assert.equal(result.fills[0].executedAt, marketBars[1].timestamp);
  assert.match(result.benchmark.note, /second|next bar/i);
});

test('injected fees are used consistently for affordability, fills, and benchmark', () => {
  const fixedPerShareFees = quantity => ({
    commission: quantity,
    spreadCost: 0,
    secFee: 0,
    totalFees: quantity
  });
  const enterImmediately = compileOrThrow(`strategy fee-seam version 1
name "Fee seam"
description "Affordability fixture."
market open, high, low, close, bar_index
entry = bar_index == 0
exit = false
size = all_cash
warmup = 0`).compiled;
  const result = new ReferenceBacktestEngine({ feeCalculator: fixedPerShareFees }).run({
    compiledStrategy: enterImmediately,
    bars: bars([10, 10, 10]),
    startingCash: 100
  });
  assert.equal(result.fills[0].quantity, 9);
  assert.equal(result.fills[0].fees.total, 9);
  assert.equal(result.fills[0].cashAfter, 1);
  assert.equal(result.benchmark.quantity, 9);
  assert.equal(result.benchmark.entryFees, 9);
});

test('baseline and conservative execution profiles are deterministic and meaningfully different', () => {
  const input = {
    compiledStrategy,
    parameters,
    bars: bars([10, 9, 8, 12, 13, 7, 6], [10, 9, 8, 12, 20, 7, 5]),
    startingCash: 10000
  };
  const engine = new ReferenceBacktestEngine();
  const baseline = engine.run({ ...input, executionProfile: 'baseline' });
  const conservative = engine.run({ ...input, executionProfile: 'conservative' });
  assert.deepEqual(engine.run({ ...input, executionProfile: 'baseline' }), baseline);
  assert.deepEqual(engine.run({ ...input, executionProfile: 'conservative' }), conservative);
  assert.equal(baseline.executionProfile.id, 'baseline-v1');
  assert.equal(conservative.executionProfile.id, 'conservative-v1');
  assert.equal(baseline.metrics.modeledSlippage, 0);
  assert.ok(conservative.metrics.modeledSlippage > 0);
  assert.ok(conservative.metrics.totalFees > baseline.metrics.totalFees);
  assert.ok(conservative.metrics.endingEquity < baseline.metrics.endingEquity);
  assert.ok(conservative.fills[0].price > conservative.fills[0].referencePrice);
  assert.ok(conservative.fills[1].price < conservative.fills[1].referencePrice);
});
