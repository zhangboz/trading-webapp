'use strict';

const crypto = require('crypto');
const { normalizeExecutionProfile } = require('./executionProfiles');
const { normalizeParameters } = require('./strategyInterpreter');

const EXPERIMENT_SPEC_VERSION = 1;
const EXPERIMENT_LIMITS = Object.freeze({
  maxCandidates: 200,
  maxFolds: 20,
  maxBars: 20_000,
  maxTotalEvaluations: 1_000,
  maxValuesPerParameter: 100
});
const OBJECTIVES = Object.freeze({
  'total-return': 'totalReturn',
  totalReturn: 'totalReturn',
  'excess-return': 'excessReturn',
  excessReturn: 'excessReturn',
  'sharpe-ratio': 'sharpeRatio',
  sharpeRatio: 'sharpeRatio',
  'calmar-ratio': 'calmarRatio',
  calmarRatio: 'calmarRatio'
});

class ExperimentValidationError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ExperimentValidationError';
    this.status = 400;
    this.apiCode = code;
    if (details) this.details = details;
  }
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])]));
  }
  return value;
}

function hashObject(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalValue(value)), 'utf8').digest('hex');
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

function deduplicate(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const key = JSON.stringify(value);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(value);
    }
  }
  return result;
}

function gridValues(name, definition, raw) {
  const valueSpec = Array.isArray(raw) ? { values: raw } : (raw || {});
  let values;
  if (Array.isArray(valueSpec.values)) {
    values = valueSpec.values.slice();
  } else if (definition.type !== 'boolean' && valueSpec.start != null && valueSpec.end != null && valueSpec.step != null) {
    const start = Number(valueSpec.start);
    const end = Number(valueSpec.end);
    const step = Number(valueSpec.step);
    if (![start, end, step].every(Number.isFinite) || step <= 0 || start > end) {
      throw new ExperimentValidationError('INVALID_PARAMETER_GRID', `${name} range requires finite start <= end and step > 0`);
    }
    values = [];
    for (let value = start, index = 0; value <= end + step * 1e-9; value = start + (++index) * step) {
      values.push(Number(value.toFixed(12)));
      if (values.length > EXPERIMENT_LIMITS.maxValuesPerParameter) break;
    }
  } else if (raw == null) {
    values = [definition.default];
  } else {
    throw new ExperimentValidationError('INVALID_PARAMETER_GRID', `${name} requires an explicit values list or numeric start/end/step range`);
  }
  values = deduplicate(values);
  if (!values.length || values.length > EXPERIMENT_LIMITS.maxValuesPerParameter) {
    throw new ExperimentValidationError('PARAMETER_VALUE_LIMIT', `${name} must contain 1-${EXPERIMENT_LIMITS.maxValuesPerParameter} distinct values`);
  }
  for (const value of values) {
    if (definition.type === 'boolean' && typeof value !== 'boolean') {
      throw new ExperimentValidationError('INVALID_PARAMETER_GRID', `${name} values must be boolean`);
    }
    if (definition.type !== 'boolean') {
      if (!Number.isFinite(Number(value))) throw new ExperimentValidationError('INVALID_PARAMETER_GRID', `${name} values must be finite numbers`);
      if (definition.type === 'integer' && !Number.isInteger(Number(value))) throw new ExperimentValidationError('INVALID_PARAMETER_GRID', `${name} values must be integers`);
      if (definition.minimum != null && Number(value) < definition.minimum) throw new ExperimentValidationError('INVALID_PARAMETER_GRID', `${name} values must be at least ${definition.minimum}`);
      if (definition.maximum != null && Number(value) > definition.maximum) throw new ExperimentValidationError('INVALID_PARAMETER_GRID', `${name} values must be at most ${definition.maximum}`);
    }
  }
  return values.map(value => definition.type === 'boolean' ? value : Number(value));
}

function parameterGrid(compiled, rawSearchSpace = {}) {
  if (!rawSearchSpace || typeof rawSearchSpace !== 'object' || Array.isArray(rawSearchSpace)) {
    throw new ExperimentValidationError('INVALID_PARAMETER_GRID', 'searchSpace must be an object keyed by declared parameter name');
  }
  const definitions = new Map(compiled.parameters.map(item => [item.name, item]));
  const unknown = Object.keys(rawSearchSpace).filter(name => !definitions.has(name));
  if (unknown.length) throw new ExperimentValidationError('UNKNOWN_EXPERIMENT_PARAMETER', `Unknown search parameters: ${unknown.join(', ')}`);
  const dimensions = compiled.parameters.map(definition => ({
    name: definition.name,
    type: definition.type,
    values: gridValues(definition.name, definition, rawSearchSpace[definition.name])
  }));
  const candidateCount = dimensions.reduce((count, item) => count * item.values.length, 1);
  if (candidateCount > EXPERIMENT_LIMITS.maxCandidates) {
    throw new ExperimentValidationError('EXPERIMENT_CANDIDATE_LIMIT', `Grid has ${candidateCount} combinations; maximum is ${EXPERIMENT_LIMITS.maxCandidates}`, {
      candidateCount,
      maximum: EXPERIMENT_LIMITS.maxCandidates
    });
  }
  const candidates = [];
  function visit(index, candidate) {
    if (index === dimensions.length) {
      candidates.push(normalizeParameters(compiled, candidate));
      return;
    }
    const dimension = dimensions[index];
    for (const value of dimension.values) visit(index + 1, { ...candidate, [dimension.name]: value });
  }
  visit(0, {});
  return { dimensions, candidates, candidateCount };
}

function normalizeValidation(type, raw = {}) {
  if (type === 'parameter-sweep') {
    if (raw.lockedTestBars != null && Number(raw.lockedTestBars) !== 0) {
      throw new ExperimentValidationError(
        'LOCKED_TEST_REQUIRES_WALK_FORWARD',
        'lockedTestBars is available only for walk-forward experiments'
      );
    }
    return { type: 'full-period' };
  }
  const mode = raw.mode || 'rolling';
  if (!['rolling', 'expanding'].includes(mode)) throw new ExperimentValidationError('INVALID_WALK_FORWARD_MODE', 'Walk-forward mode must be rolling or expanding');
  const trainingBars = Number(raw.trainingBars);
  const validationBars = Number(raw.validationBars);
  const stepBars = Number(raw.stepBars ?? validationBars);
  const lockedTestBars = Number(raw.lockedTestBars ?? 0);
  if (![trainingBars, validationBars, stepBars, lockedTestBars].every(Number.isInteger)
    || trainingBars < 2 || validationBars < 2 || stepBars < validationBars || lockedTestBars < 0) {
    throw new ExperimentValidationError('INVALID_WALK_FORWARD_WINDOWS', 'Walk-forward bar windows must be integers; training/validation >= 2, step must be at least validationBars, and locked test >= 0');
  }
  return { type: 'walk-forward', mode, trainingBars, validationBars, stepBars, lockedTestBars };
}

function walkForwardWindows(barCount, validation) {
  if (validation.type !== 'walk-forward') return [];
  const usableEnd = barCount - validation.lockedTestBars;
  const folds = [];
  for (let fold = 0; fold < EXPERIMENT_LIMITS.maxFolds; fold += 1) {
    const trainingStart = validation.mode === 'rolling' ? fold * validation.stepBars : 0;
    const trainingEnd = validation.trainingBars + fold * validation.stepBars;
    const validationStart = trainingEnd;
    const validationEnd = validationStart + validation.validationBars;
    if (validationEnd > usableEnd) break;
    folds.push({ fold: fold + 1, trainingStart, trainingEnd, validationStart, validationEnd });
  }
  if (!folds.length) throw new ExperimentValidationError('INSUFFICIENT_BARS_FOR_WALK_FORWARD', 'The selected dataset cannot form one complete training and validation fold');
  return folds;
}

function createExperimentSpec(input, { compiled, strategy, marketData, createdAt = new Date().toISOString() }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ExperimentValidationError('INVALID_EXPERIMENT_SPEC', 'Experiment input must be an object');
  const type = input.type || input.experimentType || 'parameter-sweep';
  if (!['parameter-sweep', 'walk-forward'].includes(type)) throw new ExperimentValidationError('INVALID_EXPERIMENT_TYPE', 'Experiment type must be parameter-sweep or walk-forward');
  if (!marketData || !marketData.hash || !Number.isInteger(marketData.barCount) || marketData.barCount < 2) throw new ExperimentValidationError('INVALID_EXPERIMENT_DATASET', 'Experiment requires an immutable market-data snapshot with at least two bars');
  if (marketData.barCount > EXPERIMENT_LIMITS.maxBars) throw new ExperimentValidationError('EXPERIMENT_BAR_LIMIT', `Dataset has ${marketData.barCount} bars; maximum is ${EXPERIMENT_LIMITS.maxBars}`);
  const startingCash = Number(input.startingCash ?? 10000);
  if (!Number.isFinite(startingCash) || startingCash < 100 || startingCash > 1_000_000_000) throw new ExperimentValidationError('INVALID_EXPERIMENT_CASH', 'startingCash must be from 100 to 1000000000');
  const grid = parameterGrid(compiled, input.searchSpace || {});
  const objectiveMetric = OBJECTIVES[input.objective || 'total-return'];
  if (!objectiveMetric) throw new ExperimentValidationError('INVALID_EXPERIMENT_OBJECTIVE', `Objective must be one of ${Object.keys(OBJECTIVES).filter(key => key.includes('-')).join(', ')}`);
  const validation = normalizeValidation(type, input.validation || {});
  const folds = walkForwardWindows(marketData.barCount, validation);
  const selectionProfile = normalizeExecutionProfile(input.executionProfiles?.selection || input.executionProfile || 'baseline');
  const stressProfile = normalizeExecutionProfile(input.executionProfiles?.stress || 'conservative');
  const stressEnabled = JSON.stringify(selectionProfile) !== JSON.stringify(stressProfile);
  const totalEvaluations = type === 'parameter-sweep'
    ? grid.candidateCount + (stressEnabled ? 1 : 0)
    : folds.length * (grid.candidateCount + 1 + (stressEnabled ? 1 : 0))
      + (validation.lockedTestBars > 0 ? 1 + (stressEnabled ? 1 : 0) : 0);
  if (totalEvaluations > EXPERIMENT_LIMITS.maxTotalEvaluations) {
    throw new ExperimentValidationError('EXPERIMENT_EVALUATION_LIMIT', `Experiment requires ${totalEvaluations} evaluations; maximum is ${EXPERIMENT_LIMITS.maxTotalEvaluations}`);
  }
  const riskFreeRate = Number(input.riskFreeRate ?? 0);
  if (!Number.isFinite(riskFreeRate) || riskFreeRate < -0.2 || riskFreeRate > 1) throw new ExperimentValidationError('INVALID_RISK_FREE_RATE', 'riskFreeRate must be from -0.2 to 1');
  const constraints = {
    minimumCompletedRoundTrips: Number(input.constraints?.minimumCompletedRoundTrips ?? 0),
    maximumDrawdown: input.constraints?.maximumDrawdown == null ? null : Number(input.constraints.maximumDrawdown)
  };
  if (!Number.isInteger(constraints.minimumCompletedRoundTrips) || constraints.minimumCompletedRoundTrips < 0
    || (constraints.maximumDrawdown != null && (!Number.isFinite(constraints.maximumDrawdown) || constraints.maximumDrawdown < 0 || constraints.maximumDrawdown > 1))) {
    throw new ExperimentValidationError('INVALID_EXPERIMENT_CONSTRAINTS', 'Constraints require a nonnegative integer minimumCompletedRoundTrips and maximumDrawdown from 0 to 1');
  }
  const identity = {
    contract: 'ExperimentSpec',
    version: EXPERIMENT_SPEC_VERSION,
    type,
    strategy: {
      id: strategy.id,
      version: strategy.version,
      language: strategy.language,
      languageVersion: strategy.languageVersion,
      contentHash: strategy.contentHash,
      astHash: strategy.astHash
    },
    marketData: {
      snapshotId: marketData.id,
      hash: marketData.hash,
      symbol: marketData.symbol,
      timeframe: marketData.timeframe,
      firstTimestamp: marketData.firstTimestamp,
      lastTimestamp: marketData.lastTimestamp,
      barCount: marketData.barCount,
      dataset: marketData.dataset || null,
      qualityStatus: marketData.qualityReport?.status || null
    },
    startingCash,
    searchSpace: { dimensions: grid.dimensions, candidateCount: grid.candidateCount },
    candidates: grid.candidates,
    validation,
    objective: { id: input.objective || 'total-return', metric: objectiveMetric, direction: 'maximize' },
    constraints,
    executionProfiles: { selection: selectionProfile, stress: stressProfile },
    riskFreeRate,
    deterministicTieBreaker: ['eligible-first', 'objective-descending', 'canonical-parameters-ascending'],
    resourceLimits: EXPERIMENT_LIMITS,
    workload: { candidateCount: grid.candidateCount, foldCount: folds.length, totalEvaluations }
  };
  const hash = hashObject(identity);
  return deepFreeze({
    ...identity,
    id: `es_${hash.slice(0, 24)}`,
    hash,
    createdAt
  });
}

function workloadPreview(spec, bars) {
  const folds = walkForwardWindows(bars.length, spec.validation).map(window => ({
    ...window,
    trainingRange: { firstTimestamp: bars[window.trainingStart].timestamp, lastTimestamp: bars[window.trainingEnd - 1].timestamp, barCount: window.trainingEnd - window.trainingStart },
    validationRange: { firstTimestamp: bars[window.validationStart].timestamp, lastTimestamp: bars[window.validationEnd - 1].timestamp, barCount: window.validationEnd - window.validationStart }
  }));
  const lockedStart = bars.length - (spec.validation.lockedTestBars || 0);
  return {
    contract: 'ExperimentWorkloadPreview',
    version: 1,
    experimentSpecId: spec.id,
    experimentSpecHash: spec.hash,
    ...spec.workload,
    dimensions: spec.searchSpace.dimensions,
    candidates: spec.candidates,
    folds,
    lockedTest: spec.validation.lockedTestBars > 0 ? {
      start: lockedStart,
      end: bars.length,
      firstTimestamp: bars[lockedStart].timestamp,
      lastTimestamp: bars.at(-1).timestamp,
      barCount: spec.validation.lockedTestBars
    } : null
  };
}

module.exports = {
  EXPERIMENT_LIMITS,
  EXPERIMENT_SPEC_VERSION,
  ExperimentValidationError,
  OBJECTIVES,
  createExperimentSpec,
  hashObject,
  parameterGrid,
  walkForwardWindows,
  workloadPreview
};
