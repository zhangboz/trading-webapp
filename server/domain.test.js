'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateFees,
  shouldTriggerOrder,
  validateOrderInput
} = require('./domain');

test('calculateFees preserves the minimum commission and buy fee model', () => {
  assert.deepEqual(calculateFees(1, 100, 'buy'), {
    commission: 1,
    spreadCost: 0.05,
    secFee: 0,
    totalFees: 1.05
  });
});

test('calculateFees applies SEC fees only to sells', () => {
  assert.deepEqual(calculateFees('10', '250.50', ' SELL '), {
    commission: 1,
    spreadCost: 1.25,
    secFee: 0.0696,
    totalFees: 2.32
  });
});

test('calculateFees crosses the one-dollar commission floor correctly', () => {
  assert.equal(calculateFees(100, 10, 'buy').commission, 1);
  assert.equal(calculateFees(101, 10, 'buy').commission, 1.01);
});

test('calculateFees rejects non-finite, junk, and non-positive inputs', () => {
  for (const quantity of [NaN, Infinity, 'NaN', 'Infinity', '', '10 shares']) {
    assert.throws(() => calculateFees(quantity, 10, 'buy'), TypeError);
  }
  for (const price of [NaN, -Infinity, 'NaN', '1.2.3']) {
    assert.throws(() => calculateFees(1, price, 'buy'), TypeError);
  }
  assert.throws(() => calculateFees(0, 10, 'buy'), RangeError);
  assert.throws(() => calculateFees(1, -1, 'buy'), RangeError);
  assert.throws(() => calculateFees(1, 10, 'hold'), RangeError);
});

test('shouldTriggerOrder handles both limit-order directions and boundaries', () => {
  const buy = { type: 'limit', side: 'buy', price: 100 };
  const sell = { type: 'limit', side: 'sell', price: 100 };

  assert.equal(shouldTriggerOrder(buy, 99.99), true);
  assert.equal(shouldTriggerOrder(buy, 100), true);
  assert.equal(shouldTriggerOrder(buy, 100.01), false);
  assert.equal(shouldTriggerOrder(sell, 99.99), false);
  assert.equal(shouldTriggerOrder(sell, 100), true);
  assert.equal(shouldTriggerOrder(sell, 100.01), true);
});

test('shouldTriggerOrder handles both stop-order directions and boundaries', () => {
  const buy = { type: 'stop', side: 'buy', price: 100 };
  const sell = { type: 'stop', side: 'sell', price: 100 };

  assert.equal(shouldTriggerOrder(buy, 99.99), false);
  assert.equal(shouldTriggerOrder(buy, 100), true);
  assert.equal(shouldTriggerOrder(buy, 100.01), true);
  assert.equal(shouldTriggerOrder(sell, 99.99), true);
  assert.equal(shouldTriggerOrder(sell, 100), true);
  assert.equal(shouldTriggerOrder(sell, 100.01), false);
});

test('shouldTriggerOrder does not queue-trigger market orders and rejects bad prices', () => {
  assert.equal(shouldTriggerOrder({ type: 'market', side: 'buy' }, 100), false);
  assert.throws(
    () => shouldTriggerOrder({ type: 'limit', side: 'buy', price: 'NaN' }, 100),
    TypeError
  );
  assert.throws(
    () => shouldTriggerOrder({ type: 'stop', side: 'sell', price: 100 }, Infinity),
    TypeError
  );
});

test('validateOrderInput normalizes a valid pending order', () => {
  assert.deepEqual(validateOrderInput({
    symbol: ' brk.b ',
    side: ' BUY ',
    type: ' Limit ',
    quantity: '3',
    price: '401.25'
  }), {
    ok: true,
    value: {
      symbol: 'BRK.B',
      side: 'buy',
      type: 'limit',
      quantity: 3,
      price: 401.25
    }
  });
});

test('validateOrderInput discards a market-order client price', () => {
  assert.deepEqual(validateOrderInput({
    symbol: 'aapl',
    side: 'sell',
    type: 'market',
    quantity: 2,
    price: 'NaN'
  }), {
    ok: true,
    value: {
      symbol: 'AAPL',
      side: 'sell',
      type: 'market',
      quantity: 2,
      price: null
    }
  });
});

test('validateOrderInput rejects missing and unsafe symbols', () => {
  for (const symbol of [undefined, '', '../AAPL', 'AAPL USD', 'AAPL$', 'A.B.C', 'TOO-LONG-SYMBOL']) {
    const result = validateOrderInput({
      symbol,
      side: 'buy',
      type: 'market',
      quantity: 1
    });
    assert.equal(result.ok, false, `expected ${String(symbol)} to be invalid`);
    assert.equal(typeof result.error, 'string');
  }
});

test('validateOrderInput rejects invalid side and type values', () => {
  const base = { symbol: 'AAPL', side: 'buy', type: 'market', quantity: 1 };
  assert.equal(validateOrderInput({ ...base, side: 'short' }).ok, false);
  assert.equal(validateOrderInput({ ...base, type: 'trailing-stop' }).ok, false);
  assert.equal(validateOrderInput({ ...base, side: undefined }).ok, false);
});

test('validateOrderInput rejects missing, fractional, negative, and NaN-ish quantities', () => {
  const base = { symbol: 'AAPL', side: 'buy', type: 'market' };

  for (const quantity of [undefined, null, '', 'NaN', 'Infinity', '1 share', NaN, Infinity, 0, -1, 1.5, '1.5']) {
    const result = validateOrderInput({ ...base, quantity });
    assert.equal(result.ok, false, `expected ${String(quantity)} to be invalid`);
  }
});

test('validateOrderInput requires a finite positive limit/stop price', () => {
  const base = { symbol: 'AAPL', side: 'buy', quantity: 1 };

  for (const type of ['limit', 'stop']) {
    for (const price of [undefined, null, '', 'NaN', 'Infinity', '12 dollars', NaN, Infinity, 0, -1]) {
      const result = validateOrderInput({ ...base, type, price });
      assert.equal(result.ok, false, `expected ${type} price ${String(price)} to be invalid`);
    }
  }
});
