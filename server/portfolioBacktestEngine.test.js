'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PortfolioBacktestEngine,
  alignBars,
  normalizeScheduledStrategy
} = require('./portfolioBacktestEngine');

const dates = [
  '2026-06-19T20:00:00.000Z',
  '2026-06-22T20:00:00.000Z',
  '2026-06-23T20:00:00.000Z',
  '2026-06-30T20:00:00.000Z',
  '2026-07-01T20:00:00.000Z'
];

function bars(symbol, prices = [10, 10, 10, 10, 10], timestamps = dates) {
  return timestamps.map((timestamp, index) => ({
    contract: 'MarketBar',
    version: 1,
    symbol,
    timestamp,
    timeframe: '1d',
    open: prices[index],
    high: prices[index] + 1,
    low: prices[index] - 1,
    close: prices[index],
    volume: 1000,
    source: 'TEST',
    provenance: { fixture: true }
  }));
}

function fixtureBars() {
  return Object.fromEntries(
    ['AAPL', 'NVDA', 'TSLA', 'MSFT', 'MU'].map(symbol => [symbol, bars(symbol)])
  );
}

const noFees = () => ({
  commission: 0,
  spreadCost: 0,
  secFee: 0,
  totalFees: 0
});

function rotationStrategy() {
  return {
    type: 'scheduled-target-weights',
    initialWeights: { AAPL: 0.25, NVDA: 0.25, TSLA: 0.25, MSFT: 0.25 },
    decisions: [
      {
        signalDate: '2026-06-22',
        reason: 'Software stocks are expected to weaken',
        targetWeights: { AAPL: 0.25, NVDA: 0.25, TSLA: 0.25, MU: 0.25 }
      },
      {
        signalDate: '2026-06-30',
        reason: 'Hardware stocks are overheated; keep dry powder',
        targetWeights: { AAPL: 0.25, TSLA: 0.25, CASH: 0.5 }
      }
    ]
  };
}

test('scheduled allocation decisions rotate multiple tickers and can hold cash', () => {
  const engine = new PortfolioBacktestEngine({ feeCalculator: noFees });
  const result = engine.run({
    barsBySymbol: fixtureBars(),
    strategy: rotationStrategy(),
    startingCash: 1000
  });

  const june23 = result.fills.filter(fill => fill.executedAt === dates[2]);
  assert.deepEqual(june23.map(fill => `${fill.side}:${fill.symbol}`), ['sell:MSFT', 'buy:MU']);
  assert.equal(june23.every(fill => fill.signalTimestamp === dates[1]), true);

  const july1 = result.fills.filter(fill => fill.executedAt === dates[4]);
  assert.deepEqual(july1.map(fill => `${fill.side}:${fill.symbol}`), ['sell:MU', 'sell:NVDA']);
  assert.equal(july1.every(fill => fill.signalTimestamp === dates[3]), true);
  assert.equal(result.ending.positions.find(position => position.symbol === 'MSFT').quantity, 0);
  assert.equal(result.ending.positions.find(position => position.symbol === 'MU').quantity, 0);
  assert.equal(result.ending.positions.find(position => position.symbol === 'NVDA').quantity, 0);
  assert.equal(result.ending.weights.CASH, 0.5);
  assert.equal(result.rebalances.length, 3);
});

test('portfolio engine is deterministic and exposes portfolio-level histories', () => {
  const engine = new PortfolioBacktestEngine({ feeCalculator: noFees });
  const input = {
    barsBySymbol: fixtureBars(),
    strategy: rotationStrategy(),
    startingCash: 1000
  };
  const first = engine.run(input);
  const second = engine.run(input);
  assert.deepEqual(second, first);
  assert.equal(first.histories.equity.length, dates.length);
  assert.equal(first.histories.positions[0].positions.length, 5);
  assert.equal(first.histories.allocations.length, dates.length);
  assert.equal(first.benchmark.kind, 'equal-weight-buy-and-hold');
});

test('target-weight validation enforces concentration, cash, and universe constraints', () => {
  assert.throws(() => normalizeScheduledStrategy({
    type: 'scheduled-target-weights',
    initialWeights: { AAPL: 0.8, CASH: 0.2 },
    decisions: []
  }, ['AAPL', 'MSFT'], { maxPositionWeight: 0.6 }), error => (
    error.apiCode === 'PORTFOLIO_MAX_WEIGHT_EXCEEDED'
  ));

  assert.throws(() => normalizeScheduledStrategy({
    type: 'scheduled-target-weights',
    decisions: [{
      signalDate: '2026-06-22',
      targetWeights: { AAPL: 0.5, UNKNOWN: 0.5 }
    }]
  }, ['AAPL', 'MSFT']), error => error.apiCode === 'UNKNOWN_PORTFOLIO_SYMBOL');

  assert.throws(() => normalizeScheduledStrategy({
    type: 'scheduled-target-weights',
    decisions: [{
      signalDate: '2026-06-22',
      targetWeights: { AAPL: 0.9, CASH: 0.1 }
    }]
  }, ['AAPL', 'MSFT'], { minCashWeight: 0.2 }), error => (
    error.apiCode === 'PORTFOLIO_MIN_CASH_VIOLATION'
  ));
});

test('an optional turnover cap rejects overly large scheduled rotations', () => {
  const engine = new PortfolioBacktestEngine({ feeCalculator: noFees });
  assert.throws(() => engine.run({
    barsBySymbol: fixtureBars(),
    strategy: rotationStrategy(),
    constraints: { maxTurnoverPerRebalance: 0.2 },
    startingCash: 1000
  }), error => error.apiCode === 'PORTFOLIO_TURNOVER_LIMIT_EXCEEDED');
});

test('portfolio alignment uses the exact timestamp intersection and reports dropped bars', () => {
  const aligned = alignBars({
    AAPL: bars('AAPL'),
    MSFT: bars('MSFT', [10, 10, 10, 10], dates.filter((_, index) => index !== 2))
  });
  assert.equal(aligned.frames.length, 4);
  assert.equal(aligned.alignment.droppedBarCounts.AAPL, 1);
  assert.equal(aligned.alignment.droppedBarCounts.MSFT, 0);
});
