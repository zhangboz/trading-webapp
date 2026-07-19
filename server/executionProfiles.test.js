'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createExecutionCostModel, normalizeExecutionProfile } = require('./executionProfiles');

test('execution profile presets and custom overrides are normalized and bounded', () => {
  const baseline = normalizeExecutionProfile('baseline');
  const conservative = normalizeExecutionProfile('conservative');
  assert.equal(baseline.id, 'baseline-v1');
  assert.equal(baseline.slippage.bps, 0);
  assert.equal(baseline.fees.multiplier, 1);
  assert.equal(conservative.id, 'conservative-v1');
  assert.ok(conservative.slippage.bps > baseline.slippage.bps);
  assert.ok(conservative.fees.multiplier > baseline.fees.multiplier);
  const custom = normalizeExecutionProfile({ preset: 'baseline', slippageBps: 12, feeMultiplier: 1.5 });
  assert.equal(custom.id, 'custom-baseline-v1');
  assert.equal(custom.slippage.bps, 12);
  assert.equal(custom.fees.multiplier, 1.5);
  assert.throws(() => normalizeExecutionProfile({ preset: 'baseline', slippageBps: 1001 }), error => error.apiCode === 'INVALID_EXECUTION_PROFILE');
});

test('fixed slippage is adverse on both sides and fee multipliers scale the injected fee seam', () => {
  const baseFeeCalculator = quantity => ({ commission: quantity, spreadCost: 2, secFee: 0.5, totalFees: quantity + 2.5 });
  const model = createExecutionCostModel({ preset: 'baseline', slippageBps: 100, feeMultiplier: 2 }, { baseFeeCalculator });
  assert.equal(model.executionPrice(100, 'buy'), 101);
  assert.equal(model.executionPrice(100, 'sell'), 99);
  assert.deepEqual(model.fees(3, 101, 'buy'), { commission: 6, spreadCost: 4, secFee: 1, totalFees: 11 });
  assert.equal(model.slippageCost(3, 100, 101), 3);
});
