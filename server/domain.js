'use strict';

const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const SYMBOL_PATTERN = /^(?=.{1,12}$)[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?$/;
const SIDES = new Set(['buy', 'sell']);
const ORDER_TYPES = new Set(['market', 'limit', 'stop']);

function toFiniteNumber(value, label) {
  let number;

  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string' && NUMBER_PATTERN.test(value.trim())) {
    number = Number(value.trim());
  } else {
    throw new TypeError(`${label} must be a finite number`);
  }

  if (!Number.isFinite(number)) {
    throw new TypeError(`${label} must be a finite number`);
  }

  return number;
}

function normalizeEnum(value, allowed, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }

  const normalized = value.trim().toLowerCase();
  if (!allowed.has(normalized)) {
    throw new RangeError(`${label} must be one of: ${Array.from(allowed).join(', ')}`);
  }

  return normalized;
}

/**
 * Calculate the paper-trading fees used by the application.
 *
 * Numeric strings are accepted only when the entire string is a finite number.
 * Invalid inputs throw TypeError; non-positive inputs and unknown sides throw
 * RangeError.
 */
function calculateFees(quantity, price, side) {
  const normalizedQuantity = toFiniteNumber(quantity, 'Quantity');
  const normalizedPrice = toFiniteNumber(price, 'Price');
  const normalizedSide = normalizeEnum(side, SIDES, 'Side');

  if (normalizedQuantity <= 0) {
    throw new RangeError('Quantity must be positive');
  }
  if (normalizedPrice <= 0) {
    throw new RangeError('Price must be positive');
  }

  const commission = Math.max(normalizedQuantity * 0.01, 1.00);
  const spreadCost = normalizedQuantity * normalizedPrice * 0.0005;
  const secFee = normalizedSide === 'sell'
    ? normalizedQuantity * normalizedPrice * 0.0000278
    : 0;
  const totalFees = commission + spreadCost + secFee;

  return {
    commission: Number(commission.toFixed(2)),
    spreadCost: Number(spreadCost.toFixed(2)),
    secFee: Number(secFee.toFixed(4)),
    totalFees: Number(totalFees.toFixed(2))
  };
}

/**
 * Return whether a pending limit/stop order should execute at currentPrice.
 * Market orders return false because they are executed immediately, never by
 * the pending-order scanner.
 */
function shouldTriggerOrder(order, currentPrice) {
  if (!order || typeof order !== 'object' || Array.isArray(order)) {
    throw new TypeError('Order must be an object');
  }

  const type = normalizeEnum(order.type, ORDER_TYPES, 'Type');
  const side = normalizeEnum(order.side, SIDES, 'Side');

  if (type === 'market') {
    return false;
  }

  const triggerPrice = toFiniteNumber(order.price, 'Order price');
  const normalizedCurrentPrice = toFiniteNumber(currentPrice, 'Current price');

  if (triggerPrice <= 0) {
    throw new RangeError('Order price must be positive');
  }
  if (normalizedCurrentPrice <= 0) {
    throw new RangeError('Current price must be positive');
  }

  if (type === 'limit') {
    return side === 'buy'
      ? normalizedCurrentPrice <= triggerPrice
      : normalizedCurrentPrice >= triggerPrice;
  }

  return side === 'buy'
    ? normalizedCurrentPrice >= triggerPrice
    : normalizedCurrentPrice <= triggerPrice;
}

/**
 * Validate and normalize an order payload without throwing.
 *
 * Success: { ok: true, value: { symbol, side, type, quantity, price } }
 * Failure: { ok: false, error: string }
 *
 * Market-order prices are intentionally discarded and normalized to null;
 * their execution price must come from the server's quote source.
 */
function validateOrderInput(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('Order must be an object');
    }

    if (typeof input.symbol !== 'string') {
      throw new TypeError('Symbol must be a string');
    }

    const symbol = input.symbol.trim().toUpperCase();
    if (!SYMBOL_PATTERN.test(symbol)) {
      throw new RangeError('Symbol must be 1-12 letters/numbers with at most one dot or hyphen separator');
    }

    const side = normalizeEnum(input.side, SIDES, 'Side');
    const type = normalizeEnum(input.type, ORDER_TYPES, 'Type');
    const quantity = toFiniteNumber(input.quantity, 'Quantity');

    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new RangeError('Quantity must be a positive whole number');
    }

    let price = null;
    if (type !== 'market') {
      price = toFiniteNumber(input.price, 'Price');
      if (price <= 0) {
        throw new RangeError('Price must be positive');
      }
    }

    return {
      ok: true,
      value: { symbol, side, type, quantity, price }
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Invalid order'
    };
  }
}

module.exports = { calculateFees, shouldTriggerOrder, validateOrderInput };
