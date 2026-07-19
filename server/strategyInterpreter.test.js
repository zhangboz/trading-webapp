'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ReferenceBacktestEngine } = require('./backtestEngine');
const { EXAMPLES } = require('./strategyExamples');
const { compileOrThrow } = require('./strategyLanguage');
const { StrategyInterpreter, normalizeParameters } = require('./strategyInterpreter');

function bars(closes, opens = closes) {
  return closes.map((close, index) => ({
    symbol: 'TEST',
    timestamp: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    timeframe: '1d',
    source: 'TEST',
    provenance: { fixture: true },
    open: opens[index],
    high: Math.max(opens[index], close) + 1,
    low: Math.max(0.01, Math.min(opens[index], close) - 1),
    close,
    volume: 1000 + index
  }));
}

function source(body) {
  return `strategy interpreter-test version 1
name "Interpreter test"
description "Deterministic interpreter fixture."
market open, high, low, close, volume, bar_index, in_position
${body}`;
}

test('indicator interpreter produces expected SMA, EMA, RSI, ATR, return, and rolling values', () => {
  const compiled = compileOrThrow(source(`param period integer default 3 min 2 max 10
indicator sma_value = sma(close, period)
indicator ema_value = ema(close, period)
indicator rsi_value = rsi(close, period)
indicator atr_value = atr(period)
indicator return_value = pct_return(close, period)
indicator min_value = rolling_min(low, period)
indicator max_value = rolling_max(high, period)
indicator std_value = rolling_std(close, period)
entry = false
exit = false
size = all_cash
warmup = period`)).compiled;
  const market = bars([10, 11, 12, 13, 14]);
  const runtime = new StrategyInterpreter({ compiled, bars: market });
  let result;
  for (let index = 0; index < market.length; index += 1) {
    result = runtime.evaluate(index, { inPosition: false, entryPrice: null, holdingBars: 0 });
  }
  assert.equal(result.indicatorValues.sma_value, 13);
  assert.equal(result.indicatorValues.ema_value, 13);
  assert.equal(result.indicatorValues.rsi_value, 100);
  assert.equal(result.indicatorValues.atr_value, 2);
  assert.equal(result.indicatorValues.return_value, 0.2727272727272727);
  assert.equal(result.indicatorValues.min_value, 11);
  assert.equal(result.indicatorValues.max_value, 15);
  assert.ok(Math.abs(result.indicatorValues.std_value - Math.sqrt(2 / 3)) < 1e-12);
});

test('signals at a completed bar are unchanged when future bars change', () => {
  const compiled = compileOrThrow(source(`indicator prior = lag(close, 1)
entry = close > prior
exit = close < prior
size = all_cash
warmup = 2`)).compiled;
  const firstBars = bars([10, 11, 12, 13]);
  const secondBars = bars([10, 11, 12, 999]);
  const first = new StrategyInterpreter({ compiled, bars: firstBars });
  const second = new StrategyInterpreter({ compiled, bars: secondBars });
  let firstSignal;
  let secondSignal;
  for (let index = 0; index <= 2; index += 1) {
    firstSignal = first.evaluate(index, { inPosition: false, entryPrice: null, holdingBars: 0 });
    secondSignal = second.evaluate(index, { inPosition: false, entryPrice: null, holdingBars: 0 });
  }
  assert.deepEqual(secondSignal, firstSignal);
  assert.equal(firstSignal.entry, true);
});

test('parameter overrides are typed, bounded, defaulted, and reject unknown names', () => {
  const compiled = compileOrThrow(EXAMPLES[0].source).compiled;
  assert.deepEqual(normalizeParameters(compiled, { fastPeriod: '12' }), { fastPeriod: 12, slowPeriod: 30 });
  assert.throws(() => normalizeParameters(compiled, { fastPeriod: 1 }), error => error.apiCode === 'INVALID_STRATEGY_PARAMETERS');
  assert.throws(() => normalizeParameters(compiled, { surprise: 3 }), error => error.apiCode === 'INVALID_STRATEGY_PARAMETERS');
});

test('position sizing and completed-bar risk exits feed next-bar engine orders', () => {
  const compiled = compileOrThrow(source(`entry = bar_index == 0
exit = false
size = percent_equity(0.5)
risk stop_loss_pct = 0.05
warmup = 1`)).compiled;
  const market = bars([100, 100, 90, 88], [100, 100, 90, 88]);
  const result = new ReferenceBacktestEngine().run({
    compiledStrategy: compiled,
    bars: market,
    startingCash: 10000
  });
  assert.equal(result.fills[0].side, 'buy');
  assert.ok(result.fills[0].notional < 5100);
  assert.equal(result.orders[1].reason, 'stop_loss_pct');
  assert.equal(result.orders[1].signalTimestamp, market[2].timestamp);
  assert.equal(result.fills[1].executedAt, market[3].timestamp);
});

test('execution work limits fail expensive programs without crashing', () => {
  const indicators = Array.from({ length: 32 }, (_, index) => `indicator i${index} = rolling_mean(close + ${index}, 500)`).join('\n');
  const compiled = compileOrThrow(source(`${indicators}
entry = false
exit = false
size = all_cash
warmup = 500`)).compiled;
  const market = bars(Array.from({ length: 501 }, (_, index) => 100 + index / 10));
  const runtime = new StrategyInterpreter({ compiled, bars: market });
  assert.throws(
    () => runtime.evaluate(499, { inPosition: false, entryPrice: null, holdingBars: 0 }),
    error => error.apiCode === 'DSL_EXECUTION_WORK_LIMIT'
  );
});

test('all comparisons involving unavailable indicator values evaluate false', () => {
  const market = bars([10, 11, 12, 13]);
  for (const operator of ['>', '>=', '<', '<=', '==', '!=']) {
    const compiled = compileOrThrow(source(`indicator unavailable = sma(close, 3)
entry = unavailable ${operator} 0
exit = false
size = all_cash
warmup = 0`)).compiled;
    const runtime = new StrategyInterpreter({ compiled, bars: market });
    assert.equal(runtime.evaluateNode(compiled.entry, 0), false, operator);
  }
});

test('arithmetic involving unavailable values remains unavailable', () => {
  const market = bars([10, 11, 12, 13]);
  for (const operator of ['+', '-', '*', '/']) {
    const compiled = compileOrThrow(source(`indicator unavailable = sma(close, 3)
indicator derived = unavailable ${operator} 2
entry = derived > 0
exit = false
size = all_cash
warmup = 0`)).compiled;
    const runtime = new StrategyInterpreter({ compiled, bars: market });
    assert.equal(runtime.evaluateIndicator('derived', 0), null, operator);
  }
});

test('runtime warmup resolves transitive parameterized indicator dependencies', () => {
  const compiled = compileOrThrow(source(`param period integer default 20 min 2 max 50
indicator first = sma(close, period)
indicator second = sma(first, period)
entry = second > 0
exit = false
size = all_cash
warmup = 0`)).compiled;
  const market = bars(Array.from({ length: 45 }, () => 10));
  const runtime = new StrategyInterpreter({ compiled, bars: market });
  assert.equal(runtime.warmupBars, 39);
  assert.equal(runtime.evaluate(37, { inPosition: false, entryPrice: null, holdingBars: 0 }).entry, false);
  assert.equal(runtime.evaluate(38, { inPosition: false, entryPrice: null, holdingBars: 0 }).entry, true);
});

test('transitive lookback includes lagged indicators and cross history', () => {
  const compiled = compileOrThrow(source(`param period integer default 3 min 2 max 10
indicator first = sma(close, period)
indicator delayed = lag(first, 2)
indicator second = sma(delayed, period)
entry = cross_above(second, lag(second, 1))
exit = cross_below(second, lag(second, 1))
size = all_cash
warmup = 0`)).compiled;
  const runtime = new StrategyInterpreter({ compiled, bars: bars(Array.from({ length: 12 }, (_, index) => 10 + index)) });
  assert.equal(runtime.warmupBars, 9);
  assert.equal(runtime.evaluateIndicator('first', 1), null);
  assert.equal(runtime.evaluateIndicator('delayed', 3), null);
  assert.equal(runtime.evaluateIndicator('second', 5), null);
  assert.ok(Number.isFinite(runtime.evaluateIndicator('second', 6)));
});
