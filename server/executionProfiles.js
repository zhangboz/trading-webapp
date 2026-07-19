'use strict';

const { calculateFees } = require('./domain');

const PROFILE_VERSION = 1;
const BASELINE_PROFILE = Object.freeze({
  contract: 'ExecutionProfile',
  version: PROFILE_VERSION,
  id: 'baseline-v1',
  label: 'Baseline application costs',
  fillModel: 'next-bar-open-whole-share-long-only',
  slippage: Object.freeze({ model: 'fixed-bps', bps: 0 }),
  fees: Object.freeze({ model: 'application-paper-fees', version: 1, multiplier: 1 })
});
const CONSERVATIVE_PROFILE = Object.freeze({
  contract: 'ExecutionProfile',
  version: PROFILE_VERSION,
  id: 'conservative-v1',
  label: 'Conservative cost stress',
  fillModel: 'next-bar-open-whole-share-long-only',
  slippage: Object.freeze({ model: 'fixed-bps', bps: 25 }),
  fees: Object.freeze({ model: 'application-paper-fees', version: 1, multiplier: 2 })
});

function number(value, fallback) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function normalizeExecutionProfile(input = 'baseline') {
  const raw = typeof input === 'string' ? { preset: input } : (input || {});
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Execution profile must be a preset name or object');
  const presetName = String(raw.preset || raw.id || 'baseline').toLowerCase();
  const preset = ['baseline', 'baseline-v1'].includes(presetName)
    ? BASELINE_PROFILE
    : ['conservative', 'conservative-v1'].includes(presetName)
      ? CONSERVATIVE_PROFILE
      : null;
  if (!preset) {
    const error = new RangeError(`Unknown execution profile preset ${presetName}`);
    error.status = 400;
    error.apiCode = 'INVALID_EXECUTION_PROFILE';
    throw error;
  }
  const slippageBps = number(raw.slippageBps ?? raw.slippage?.bps, preset.slippage.bps);
  const feeMultiplier = number(raw.feeMultiplier ?? raw.fees?.multiplier, preset.fees.multiplier);
  if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 1000) {
    const error = new RangeError('Execution profile slippageBps must be from 0 to 1000');
    error.status = 400;
    error.apiCode = 'INVALID_EXECUTION_PROFILE';
    throw error;
  }
  if (!Number.isFinite(feeMultiplier) || feeMultiplier < 0 || feeMultiplier > 100) {
    const error = new RangeError('Execution profile feeMultiplier must be from 0 to 100');
    error.status = 400;
    error.apiCode = 'INVALID_EXECUTION_PROFILE';
    throw error;
  }
  const custom = slippageBps !== preset.slippage.bps || feeMultiplier !== preset.fees.multiplier;
  return {
    contract: 'ExecutionProfile',
    version: PROFILE_VERSION,
    id: custom ? `custom-${preset.id}` : preset.id,
    preset: preset.id,
    label: custom ? `Custom ${preset.label.toLowerCase()}` : preset.label,
    fillModel: preset.fillModel,
    slippage: { model: 'fixed-bps', bps: slippageBps },
    fees: { model: 'application-paper-fees', version: 1, multiplier: feeMultiplier }
  };
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}

function createExecutionCostModel(profileInput, { baseFeeCalculator = calculateFees } = {}) {
  const profile = normalizeExecutionProfile(profileInput);
  return {
    profile,
    executionPrice(referencePrice, side) {
      const direction = side === 'buy' ? 1 : -1;
      return referencePrice * (1 + direction * profile.slippage.bps / 10_000);
    },
    fees(quantity, price, side) {
      const base = baseFeeCalculator(quantity, price, side);
      const multiplier = profile.fees.multiplier;
      const commission = round(base.commission * multiplier, 2);
      const spreadCost = round(base.spreadCost * multiplier, 2);
      const secFee = round(base.secFee * multiplier, 4);
      return {
        commission,
        spreadCost,
        secFee,
        totalFees: round(commission + spreadCost + secFee, 2)
      };
    },
    slippageCost(quantity, referencePrice, executionPrice) {
      return Math.abs(executionPrice - referencePrice) * quantity;
    }
  };
}

function executionProfilePresets() {
  return [normalizeExecutionProfile('baseline'), normalizeExecutionProfile('conservative')];
}

module.exports = {
  BASELINE_PROFILE,
  CONSERVATIVE_PROFILE,
  PROFILE_VERSION,
  createExecutionCostModel,
  executionProfilePresets,
  normalizeExecutionProfile
};
