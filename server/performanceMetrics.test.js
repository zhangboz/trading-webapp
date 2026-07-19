'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePerformanceMetrics } = require('./performanceMetrics');

function point(equity, index) {
  return { timestamp: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`, equity };
}

test('fixture metrics have manually checkable returns, drawdown, trades, exposure, and costs', () => {
  const equityHistory = [100, 110, 99, 118.8].map(point);
  const result = calculatePerformanceMetrics({
    equityHistory,
    positionHistory: [0, 1, 1, 0].map(quantity => ({ quantity })),
    fills: [{ notional: 100 }, { notional: 120 }],
    completedRoundTrips: [{ pnl: 20, holdingBars: 2 }],
    startingCash: 100,
    benchmark: { totalReturn: 0.1 },
    totalFees: 2,
    totalSlippage: 1,
    timeframe: '1d',
    riskFreeRate: 0
  });
  assert.deepEqual(result.returns.map(item => item.return), [0.1, -0.1, 0.2]);
  assert.equal(result.metrics.totalReturn, 0.188);
  assert.equal(result.metrics.excessReturn, 0.088);
  assert.equal(result.metrics.maximumDrawdown, 0.1);
  assert.equal(result.metrics.maximumDrawdownDurationBars, 1);
  assert.equal(result.metrics.exposurePercentage, 0.5);
  assert.equal(result.metrics.completedRoundTrips, 1);
  assert.equal(result.metrics.winRate, 1);
  assert.equal(result.metrics.averageWin, 20);
  assert.equal(result.metrics.averageLoss, null);
  assert.equal(result.metrics.averageHoldingPeriodBars, 2);
  assert.equal(result.metrics.totalFees, 2);
  assert.equal(result.metrics.modeledSlippage, 1);
  assert.equal(result.metrics.annualizedReturn, null);
  assert.equal(result.metrics.sharpeRatio, null);
  assert.ok(result.warnings.some(item => item.code === 'INSUFFICIENT_RETURN_OBSERVATIONS'));
});

test('annualized and risk-adjusted metrics are emitted only with enough non-degenerate observations', () => {
  const returns = Array.from({ length: 20 }, (_, index) => index % 2 === 0 ? 0.01 : -0.005);
  const equities = [100];
  for (const value of returns) equities.push(equities.at(-1) * (1 + value));
  const result = calculatePerformanceMetrics({
    equityHistory: equities.map(point),
    positionHistory: equities.map(() => ({ quantity: 1 })),
    fills: [],
    completedRoundTrips: [],
    startingCash: 100,
    benchmark: { totalReturn: 0 },
    totalFees: 0,
    totalSlippage: 0,
    timeframe: '1d',
    riskFreeRate: 0.02
  });
  assert.equal(result.metrics.returnObservationCount, 20);
  assert.equal(result.metrics.periodsPerYear, 252);
  assert.ok(Number.isFinite(result.metrics.annualizedReturn));
  assert.ok(Number.isFinite(result.metrics.annualizedVolatility));
  assert.ok(Number.isFinite(result.metrics.sharpeRatio));
  assert.ok(Number.isFinite(result.metrics.sortinoRatio));
  assert.ok(Number.isFinite(result.metrics.calmarRatio));
  assert.equal(result.metrics.annualRiskFreeRate, 0.02);
  assert.equal(result.warnings.some(item => item.code === 'INSUFFICIENT_RETURN_OBSERVATIONS'), false);
});
