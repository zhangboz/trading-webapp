'use strict';

const { normalizeExecutionProfile } = require('./executionProfiles');
const { ExperimentValidationError, hashObject, parameterGrid } = require('./experimentSpec');

const PANEL_EXPERIMENT_SPEC_VERSION = 1;
const PANEL_EXPERIMENT_LIMITS = Object.freeze({
  maxCandidates: 20,
  maxFolds: 12,
  maxTotalEvaluations: 5_000,
  requiredCategoryCount: 5
});
const PANEL_VALIDATION_DEFAULTS = Object.freeze({
  mode: 'rolling',
  trainingBars: 756,
  validationBars: 252,
  stepBars: 252,
  lockedTestBars: 504
});

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

function text(value, field) {
  const normalized = String(value || '').trim();
  if (normalized.length < 10 || normalized.length > 2_000) {
    throw new ExperimentValidationError(
      'INVALID_PANEL_RESEARCH_PROTOCOL',
      `${field} must be plain text from 10 to 2000 characters`
    );
  }
  return normalized;
}

function normalizeMember(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ExperimentValidationError('INVALID_PANEL_UNIVERSE', `Universe member ${index + 1} must be an object`);
  }
  const symbol = String(raw.symbol || '').trim().toUpperCase();
  const category = String(raw.category || '').trim();
  const snapshotId = String(raw.snapshotId || raw.marketDataSnapshotId || '').trim();
  const hash = String(raw.hash || raw.snapshotHash || '').trim();
  const timeframe = String(raw.timeframe || '1d').trim();
  if (!symbol || !category || !snapshotId || !/^[a-f0-9]{64}$/i.test(hash)) {
    throw new ExperimentValidationError(
      'INVALID_PANEL_UNIVERSE',
      `Universe member ${index + 1} requires symbol, category, snapshotId, and a SHA-256 snapshot hash`
    );
  }
  if (timeframe !== '1d') {
    throw new ExperimentValidationError('INVALID_PANEL_TIMEFRAME', 'Panel walk-forward experiments currently require daily data');
  }
  return {
    order: index,
    symbol,
    category,
    name: String(raw.name || symbol),
    datasetId: raw.datasetId || null,
    revisionId: raw.revisionId || null,
    snapshotId,
    hash: hash.toLowerCase(),
    timeframe,
    firstTimestamp: raw.firstTimestamp || null,
    lastTimestamp: raw.lastTimestamp || null,
    barCount: Number.isInteger(raw.barCount) ? raw.barCount : null,
    provider: raw.provider || null,
    adjustmentStatus: raw.adjustmentStatus || null,
    requestedRange: raw.requestedRange || null,
    availableRange: raw.availableRange || null,
    retrievedAt: raw.retrievedAt || null,
    sourceBadge: raw.sourceBadge || null,
    provenance: raw.provenance || raw.datasetIdentity || null
  };
}

function normalizeUniverse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.members)) {
    throw new ExperimentValidationError('INVALID_PANEL_UNIVERSE', 'Panel experiments require an ordered universe with members');
  }
  const members = raw.members.map(normalizeMember);
  const duplicate = members.find((member, index) => members.findIndex(item => item.symbol === member.symbol) !== index);
  if (duplicate) {
    throw new ExperimentValidationError('DUPLICATE_PANEL_MEMBER', `Universe contains duplicate member ${duplicate.symbol}`);
  }
  const categories = [...new Set(members.map(member => member.category))];
  if (categories.length !== PANEL_EXPERIMENT_LIMITS.requiredCategoryCount) {
    throw new ExperimentValidationError(
      'INVALID_PANEL_CATEGORY_COUNT',
      `Panel experiments require exactly ${PANEL_EXPERIMENT_LIMITS.requiredCategoryCount} represented categories`,
      { observed: categories.length, categories }
    );
  }
  const suppliedHash = String(raw.hash || '').trim();
  if (suppliedHash && !/^[a-f0-9]{64}$/i.test(suppliedHash)) {
    throw new ExperimentValidationError(
      'INVALID_PANEL_UNIVERSE',
      'Universe hash must be a SHA-256 identity'
    );
  }
  return {
    id: String(raw.id || '').trim() || null,
    definitionId: String(raw.definition?.id || raw.definitionId || raw.id || '').trim() || null,
    definitionHash: String(raw.definition?.hash || raw.definitionHash || '').trim() || null,
    snapshotId: String(raw.snapshotId || (raw.contract === 'UniverseSnapshot' ? raw.id : '')).trim() || null,
    hash: suppliedHash.toLowerCase() || hashObject({
      members: members.map(({ order, symbol, category, snapshotId, hash, timeframe }) => ({
        order, symbol, category, snapshotId, hash, timeframe
      }))
    }),
    label: String(raw.label || raw.name || raw.definition?.name || '').trim() || null,
    provider: raw.provider || null,
    requestedRange: raw.requestedRange || null,
    acquisitionPlan: raw.acquisitionPlan || null,
    members,
    categories
  };
}

function normalizeSeriesInput(series) {
  if (Array.isArray(series)) return series;
  if (series && typeof series === 'object') {
    return Object.entries(series).map(([symbol, bars]) => ({ symbol, bars }));
  }
  return null;
}

function alignPanelSeries(seriesInput, members) {
  const series = normalizeSeriesInput(seriesInput);
  if (!series) {
    throw new ExperimentValidationError(
      'PANEL_SERIES_REQUIRED',
      'Panel spec creation requires member series so exact common sessions can be frozen'
    );
  }
  const bySymbol = new Map(series.map(item => [String(item.symbol || '').trim().toUpperCase(), item.bars]));
  const maps = new Map();
  const inputBarCounts = {};
  for (const member of members) {
    const bars = bySymbol.get(member.symbol);
    if (!Array.isArray(bars) || bars.length < 2) {
      throw new ExperimentValidationError('PANEL_MEMBER_SERIES_MISSING', `${member.symbol} requires at least two market bars`);
    }
    let previousTimestamp = '';
    const timestampMap = new Map();
    for (const bar of bars) {
      if (!bar || typeof bar !== 'object' || !bar.timestamp || bar.timestamp <= previousTimestamp) {
        throw new ExperimentValidationError(
          'INVALID_PANEL_MEMBER_SERIES',
          `${member.symbol} bars must have unique ascending timestamps`
        );
      }
      if (bar.symbol && String(bar.symbol).toUpperCase() !== member.symbol) {
        throw new ExperimentValidationError(
          'PANEL_MEMBER_SYMBOL_MISMATCH',
          `${member.symbol} series contains a ${bar.symbol} bar`
        );
      }
      if (bar.timeframe && bar.timeframe !== member.timeframe) {
        throw new ExperimentValidationError(
          'INVALID_PANEL_TIMEFRAME',
          `${member.symbol} series does not match the universe timeframe`
        );
      }
      for (const field of ['open', 'high', 'low', 'close']) {
        if (!Number.isFinite(bar[field]) || bar[field] <= 0) {
          throw new ExperimentValidationError(
            'INVALID_PANEL_MEMBER_SERIES',
            `${member.symbol} ${bar.timestamp} ${field} must be a positive finite number`
          );
        }
      }
      timestampMap.set(bar.timestamp, bar);
      previousTimestamp = bar.timestamp;
    }
    maps.set(member.symbol, timestampMap);
    inputBarCounts[member.symbol] = bars.length;
  }
  const firstBars = bySymbol.get(members[0].symbol);
  const timestamps = firstBars
    .map(bar => bar.timestamp)
    .filter(timestamp => members.every(member => maps.get(member.symbol).has(timestamp)));
  if (timestamps.length < 2) {
    throw new ExperimentValidationError(
      'INSUFFICIENT_COMMON_PANEL_SESSIONS',
      'Universe members must share at least two exact timestamps'
    );
  }
  const barsBySymbol = Object.fromEntries(members.map(member => [
    member.symbol,
    timestamps.map(timestamp => maps.get(member.symbol).get(timestamp))
  ]));
  return {
    barsBySymbol,
    timestamps,
    metadata: {
      method: 'exact-timestamp-intersection',
      commonBarCount: timestamps.length,
      firstTimestamp: timestamps[0],
      lastTimestamp: timestamps.at(-1),
      timestampHash: hashObject(timestamps),
      inputBarCounts,
      droppedBarCounts: Object.fromEntries(members.map(member => [
        member.symbol,
        inputBarCounts[member.symbol] - timestamps.length
      ]))
    }
  };
}

function normalizeValidation(raw = {}) {
  const values = { ...PANEL_VALIDATION_DEFAULTS, ...(raw || {}) };
  if (values.mode !== 'rolling') {
    throw new ExperimentValidationError(
      'INVALID_PANEL_WALK_FORWARD_MODE',
      'Panel walk-forward currently uses rolling training windows'
    );
  }
  for (const field of ['trainingBars', 'validationBars', 'stepBars', 'lockedTestBars']) {
    values[field] = Number(values[field]);
  }
  if (![values.trainingBars, values.validationBars, values.stepBars, values.lockedTestBars].every(Number.isInteger)
    || values.trainingBars < 2
    || values.validationBars < 2
    || values.stepBars < values.validationBars
    || values.lockedTestBars < 2) {
    throw new ExperimentValidationError(
      'INVALID_PANEL_WALK_FORWARD_WINDOWS',
      'Panel windows require integer training/validation/locked periods of at least two bars and a step at least as large as validation'
    );
  }
  return values;
}

function panelWalkForwardWindows(barCount, validation) {
  const usableEnd = barCount - validation.lockedTestBars;
  const folds = [];
  for (let fold = 0; ; fold += 1) {
    const trainingStart = fold * validation.stepBars;
    const trainingEnd = trainingStart + validation.trainingBars;
    const validationStart = trainingEnd;
    const validationEnd = validationStart + validation.validationBars;
    if (validationEnd > usableEnd) break;
    folds.push({
      fold: fold + 1,
      trainingStart,
      trainingEnd,
      validationStart,
      validationEnd
    });
  }
  if (!folds.length) {
    throw new ExperimentValidationError(
      'INSUFFICIENT_BARS_FOR_PANEL_WALK_FORWARD',
      'The common panel history cannot form one complete training, validation, and locked-test period'
    );
  }
  if (folds.length > PANEL_EXPERIMENT_LIMITS.maxFolds) {
    throw new ExperimentValidationError(
      'PANEL_FOLD_LIMIT',
      `Panel requires ${folds.length} folds; maximum is ${PANEL_EXPERIMENT_LIMITS.maxFolds}`,
      { observed: folds.length, maximum: PANEL_EXPERIMENT_LIMITS.maxFolds }
    );
  }
  return folds;
}

function normalizeSupportSeries(raw = []) {
  if (!Array.isArray(raw)) {
    throw new ExperimentValidationError('INVALID_PANEL_SUPPORT_SERIES', 'supportSeries must be an array');
  }
  const symbols = new Set();
  return raw.map((item, index) => {
    const symbol = String(item?.symbol || '').trim().toUpperCase();
    const snapshotId = String(item?.snapshotId || item?.marketDataSnapshotId || '').trim();
    const hash = String(item?.hash || item?.snapshotHash || '').trim();
    if (!symbol || !snapshotId || !/^[a-f0-9]{64}$/i.test(hash) || symbols.has(symbol)) {
      throw new ExperimentValidationError(
        'INVALID_PANEL_SUPPORT_SERIES',
        `Support series ${index + 1} requires a unique symbol, snapshotId, and SHA-256 hash`
      );
    }
    symbols.add(symbol);
    return {
      symbol,
      role: String(item.role || 'research-context'),
      snapshotId,
      hash: hash.toLowerCase(),
      timeframe: String(item.timeframe || '1d'),
      provenance: item.provenance || null
    };
  });
}

function normalizeCashProxy(raw, supportSeries) {
  if (!raw) return { mode: 'zero-yield', supportSymbol: null, appliedToReturns: false };
  const mode = String(raw.mode || 'risk-context-only');
  if (mode !== 'risk-context-only') {
    throw new ExperimentValidationError(
      'UNSUPPORTED_PANEL_CASH_PROXY_ACCOUNTING',
      'This panel engine accepts a cash proxy as research context only; it does not silently alter trade cash balances'
    );
  }
  const supportSymbol = String(raw.symbol || raw.supportSymbol || '').trim().toUpperCase();
  if (!supportSeries.some(item => item.symbol === supportSymbol)) {
    throw new ExperimentValidationError(
      'PANEL_CASH_PROXY_NOT_FOUND',
      'cashProxy must reference a symbol in supportSeries'
    );
  }
  return {
    mode,
    supportSymbol,
    appliedToReturns: false,
    interpretation: 'Investable cash proxy supplied for context; no cash yield is accrued by the reference engine.'
  };
}

function createPanelExperimentSpec(input, {
  compiled,
  strategy,
  universe: rawUniverse,
  series,
  createdAt = new Date().toISOString()
}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ExperimentValidationError('INVALID_PANEL_EXPERIMENT_SPEC', 'Panel experiment input must be an object');
  }
  if (input.type != null && input.type !== 'panel-walk-forward') {
    throw new ExperimentValidationError(
      'INVALID_PANEL_EXPERIMENT_TYPE',
      'Panel experiment type must be panel-walk-forward'
    );
  }
  if (!compiled || !Array.isArray(compiled.parameters)) {
    throw new ExperimentValidationError('INVALID_PANEL_STRATEGY', 'Panel experiments require a compiled strategy');
  }
  if (!strategy || typeof strategy !== 'object' || !strategy.id || !strategy.contentHash || !strategy.astHash) {
    throw new ExperimentValidationError(
      'INVALID_PANEL_STRATEGY',
      'Panel experiments require immutable strategy version and compiler identities'
    );
  }
  const universe = normalizeUniverse(rawUniverse);
  const aligned = alignPanelSeries(series, universe.members);
  const hypothesis = text(input.hypothesis, 'hypothesis');
  const decisionRule = text(input.decisionRule, 'decisionRule');
  const validation = normalizeValidation(input.validation);
  const folds = panelWalkForwardWindows(aligned.metadata.commonBarCount, validation);
  const grid = parameterGrid(compiled, input.searchSpace || {});
  if (grid.candidateCount > PANEL_EXPERIMENT_LIMITS.maxCandidates) {
    throw new ExperimentValidationError(
      'PANEL_CANDIDATE_LIMIT',
      `Panel grid has ${grid.candidateCount} candidates; maximum is ${PANEL_EXPERIMENT_LIMITS.maxCandidates}`,
      { observed: grid.candidateCount, maximum: PANEL_EXPERIMENT_LIMITS.maxCandidates }
    );
  }
  const startingCash = Number(input.startingCash ?? 10_000);
  if (!Number.isFinite(startingCash) || startingCash < 100 || startingCash > 1_000_000_000) {
    throw new ExperimentValidationError('INVALID_PANEL_STARTING_CASH', 'startingCash must be from 100 to 1000000000');
  }
  const riskFreeRate = Number(input.riskFreeRate ?? 0);
  if (!Number.isFinite(riskFreeRate) || riskFreeRate < -0.2 || riskFreeRate > 1) {
    throw new ExperimentValidationError('INVALID_PANEL_RISK_FREE_RATE', 'riskFreeRate must be from -0.2 to 1');
  }
  const selectionProfile = normalizeExecutionProfile(
    input.executionProfiles?.selection || input.executionProfile || 'baseline'
  );
  const stressProfile = normalizeExecutionProfile(input.executionProfiles?.stress || 'conservative');
  const stressEnabled = JSON.stringify(selectionProfile) !== JSON.stringify(stressProfile);
  const memberCount = universe.members.length;
  const totalEvaluations = folds.length * memberCount * (grid.candidateCount + 1 + (stressEnabled ? 1 : 0))
    + memberCount * (1 + (stressEnabled ? 1 : 0));
  if (totalEvaluations > PANEL_EXPERIMENT_LIMITS.maxTotalEvaluations) {
    throw new ExperimentValidationError(
      'PANEL_EVALUATION_LIMIT',
      `Panel requires ${totalEvaluations} member evaluations; maximum is ${PANEL_EXPERIMENT_LIMITS.maxTotalEvaluations}`,
      { observed: totalEvaluations, maximum: PANEL_EXPERIMENT_LIMITS.maxTotalEvaluations }
    );
  }
  const supportSeries = normalizeSupportSeries(input.supportSeries || rawUniverse.supportSeries || []);
  const cashProxy = normalizeCashProxy(input.cashProxy, supportSeries);
  const identity = {
    contract: 'PanelWalkForwardSpec',
    version: PANEL_EXPERIMENT_SPEC_VERSION,
    type: 'panel-walk-forward',
    hypothesis,
    decisionRule,
    strategy: {
      id: strategy.id,
      version: strategy.version,
      language: strategy.language,
      languageVersion: strategy.languageVersion,
      contentHash: strategy.contentHash,
      astHash: strategy.astHash
    },
    universe,
    commonSessions: aligned.metadata,
    supportSeries,
    cashProxy,
    startingCash,
    searchSpace: { dimensions: grid.dimensions, candidateCount: grid.candidateCount },
    candidates: grid.candidates,
    validation,
    objective: {
      id: 'category-balanced-median-excess-return',
      direction: 'maximize',
      description: 'Median of category-level median member excess returns; this is panel evidence, not a portfolio return.'
    },
    deterministicTieBreaker: [
      'category-balanced-median-excess-return-descending',
      'benchmark-win-breadth-descending',
      'category-balanced-median-maximum-drawdown-ascending',
      'canonical-parameters-ascending'
    ],
    executionProfiles: { selection: selectionProfile, stress: stressProfile },
    riskFreeRate,
    resourceLimits: PANEL_EXPERIMENT_LIMITS,
    workload: {
      candidateCount: grid.candidateCount,
      foldCount: folds.length,
      memberCount,
      categoryCount: universe.categories.length,
      totalEvaluations
    }
  };
  const hash = hashObject(identity);
  return deepFreeze({
    ...identity,
    id: `pwes_${hash.slice(0, 24)}`,
    hash,
    createdAt
  });
}

function panelWorkloadPreview(spec, series) {
  const aligned = alignPanelSeries(series, spec.universe.members);
  if (aligned.metadata.timestampHash !== spec.commonSessions.timestampHash) {
    throw new ExperimentValidationError(
      'PANEL_COMMON_SESSIONS_CHANGED',
      'Current member series no longer resolve to the common sessions frozen in the panel spec'
    );
  }
  const folds = panelWalkForwardWindows(aligned.timestamps.length, spec.validation).map(window => ({
    ...window,
    trainingRange: {
      firstTimestamp: aligned.timestamps[window.trainingStart],
      lastTimestamp: aligned.timestamps[window.trainingEnd - 1],
      barCount: window.trainingEnd - window.trainingStart
    },
    validationRange: {
      firstTimestamp: aligned.timestamps[window.validationStart],
      lastTimestamp: aligned.timestamps[window.validationEnd - 1],
      barCount: window.validationEnd - window.validationStart
    }
  }));
  const lockedStart = aligned.timestamps.length - spec.validation.lockedTestBars;
  return {
    contract: 'PanelExperimentWorkloadPreview',
    version: 1,
    experimentSpecId: spec.id,
    experimentSpecHash: spec.hash,
    ...spec.workload,
    commonSessions: spec.commonSessions,
    members: spec.universe.members,
    categories: spec.universe.categories,
    dimensions: spec.searchSpace.dimensions,
    candidates: spec.candidates,
    folds,
    lockedTest: {
      start: lockedStart,
      end: aligned.timestamps.length,
      firstTimestamp: aligned.timestamps[lockedStart],
      lastTimestamp: aligned.timestamps.at(-1),
      barCount: spec.validation.lockedTestBars
    }
  };
}

module.exports = {
  PANEL_EXPERIMENT_LIMITS,
  PANEL_EXPERIMENT_SPEC_VERSION,
  PANEL_VALIDATION_DEFAULTS,
  alignPanelSeries,
  createPanelExperimentSpec,
  normalizeUniverse,
  panelWalkForwardWindows,
  panelWorkloadPreview
};
