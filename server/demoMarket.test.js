const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEMO_STOCKS,
  generateDemoCandles
} = require('./demoMarket');

const RANGE = {
  startDate: '2023-01-01',
  endDate: '2025-12-31'
};

function standardDeviation(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce(
    (sum, value) => sum + (value - mean) ** 2,
    0
  ) / values.length;
  return Math.sqrt(variance);
}

function correlation(first, second) {
  const firstMean = first.reduce((sum, value) => sum + value, 0) / first.length;
  const secondMean = second.reduce((sum, value) => sum + value, 0) / second.length;
  let covariance = 0;
  let firstVariance = 0;
  let secondVariance = 0;

  for (let index = 0; index < first.length; index += 1) {
    const firstDelta = first[index] - firstMean;
    const secondDelta = second[index] - secondMean;
    covariance += firstDelta * secondDelta;
    firstVariance += firstDelta ** 2;
    secondVariance += secondDelta ** 2;
  }

  return covariance / Math.sqrt(firstVariance * secondVariance);
}

test('demo candles are exactly deterministic for the same dates and seed version', () => {
  const first = generateDemoCandles(RANGE);
  const second = generateDemoCandles(RANGE);

  assert.deepEqual(second, first);
  assert.notDeepEqual(generateDemoCandles({ ...RANGE, seedVersion: 99 }), first);
});

test('every generated candle has valid finite OHLCV values', () => {
  const rows = generateDemoCandles(RANGE);
  assert.ok(rows.length > 3_700, 'expected roughly three years of actual exchange sessions for five symbols');

  for (const row of rows) {
    const values = [row.open, row.high, row.low, row.close, row.volume];
    assert.ok(values.every(Number.isFinite), `${row.symbol} ${row.date} must be finite`);
    assert.ok(row.low > 0, `${row.symbol} ${row.date} low must be positive`);
    assert.ok(
      row.high >= Math.max(row.open, row.close),
      `${row.symbol} ${row.date} high must contain the body`
    );
    assert.ok(
      row.low <= Math.min(row.open, row.close),
      `${row.symbol} ${row.date} low must contain the body`
    );
    assert.ok(row.volume > 0, `${row.symbol} ${row.date} volume must be positive`);
    assert.equal(row.source, 'DEMO');

    const weekday = new Date(`${row.date}T00:00:00.000Z`).getUTCDay();
    assert.notEqual(weekday, 0);
    assert.notEqual(weekday, 6);
  }
});

test('returns and independent wick shapes vary rather than following a symmetric formula', () => {
  const rows = generateDemoCandles(RANGE);

  for (const stock of DEMO_STOCKS) {
    const candles = rows.filter(row => row.symbol === stock.symbol);
    const bodyReturns = candles.map(row => Math.log(row.close / row.open));
    const uniqueReturns = new Set(bodyReturns.map(value => value.toFixed(5)));
    const wickDifferences = candles.map(row => {
      const upper = Math.log(row.high / Math.max(row.open, row.close));
      const lower = Math.log(Math.min(row.open, row.close) / row.low);
      return upper - lower;
    });
    const nearlySymmetric = wickDifferences.filter(value => Math.abs(value) < 0.00001);

    assert.ok(standardDeviation(bodyReturns) > 0.006, `${stock.symbol} returns should vary`);
    assert.ok(uniqueReturns.size > 350, `${stock.symbol} should have varied daily returns`);
    assert.ok(
      nearlySymmetric.length < candles.length * 0.03,
      `${stock.symbol} upper and lower wicks should be independent`
    );
    assert.ok(
      standardDeviation(wickDifferences) > 0.001,
      `${stock.symbol} wick proportions should vary`
    );
  }
});

test('the feed includes occasional gaps or shocks and activity-sensitive volume', () => {
  const rows = generateDemoCandles(RANGE);
  const eventMoves = [];
  const activity = [];
  const normalizedVolume = [];

  for (const stock of DEMO_STOCKS) {
    const candles = rows.filter(row => row.symbol === stock.symbol);
    for (let index = 0; index < candles.length; index += 1) {
      const row = candles[index];
      const previous = candles[index - 1];
      const bodyReturn = Math.abs(Math.log(row.close / row.open));
      const gapReturn = previous ? Math.abs(Math.log(row.open / previous.close)) : 0;
      const rangeReturn = Math.log(row.high / row.low);

      if (Math.max(bodyReturn, gapReturn) > stock.volatility * 3) {
        eventMoves.push({ symbol: stock.symbol, date: row.date });
      }
      activity.push(bodyReturn + gapReturn + rangeReturn);
      normalizedVolume.push(row.volume / stock.baseVolume);
    }
  }

  assert.ok(eventMoves.length >= 20, 'expected deterministic rare shocks and gaps');
  assert.ok(
    correlation(activity, normalizedVolume) > 0.35,
    'volume should rise with absolute returns and trading range'
  );
});
