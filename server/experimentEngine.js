'use strict';

const { ReferenceBacktestEngine } = require('./backtestEngine');
const { createMarketDataSnapshot } = require('./marketDataSnapshot');
const { calculatePerformanceMetrics } = require('./performanceMetrics');
const { walkForwardWindows } = require('./experimentSpec');

class ExperimentCancelledError extends Error {
  constructor() {
    super('Experiment cancelled between evaluations');
    this.name = 'ExperimentCancelledError';
    this.apiCode = 'EXPERIMENT_CANCELLED';
  }
}

function parametersKey(parameters) {
  return JSON.stringify(Object.keys(parameters).sort().map(name => [name, parameters[name]]));
}

function eligibility(metrics, constraints) {
  const reasons = [];
  if (metrics.completedRoundTrips < constraints.minimumCompletedRoundTrips) {
    reasons.push({
      code: 'MINIMUM_ROUND_TRIPS_NOT_MET',
      observed: metrics.completedRoundTrips,
      required: constraints.minimumCompletedRoundTrips
    });
  }
  if (constraints.maximumDrawdown != null && metrics.maximumDrawdown > constraints.maximumDrawdown) {
    reasons.push({
      code: 'MAXIMUM_DRAWDOWN_EXCEEDED',
      observed: metrics.maximumDrawdown,
      maximum: constraints.maximumDrawdown
    });
  }
  return { eligible: reasons.length === 0, reasons };
}

function selectionEntry(evaluation, spec) {
  const objectiveValue = evaluation.metrics[spec.objective.metric];
  const constraint = eligibility(evaluation.metrics, spec.constraints);
  return {
    evaluationId: evaluation.id,
    candidateIndex: evaluation.candidateIndex,
    parameters: evaluation.parameters,
    objectiveMetric: spec.objective.metric,
    objectiveValue: Number.isFinite(objectiveValue) ? objectiveValue : null,
    metricAvailable: Number.isFinite(objectiveValue),
    eligible: constraint.eligible && Number.isFinite(objectiveValue),
    constraintReasons: constraint.reasons,
    metrics: evaluation.metrics,
    warnings: evaluation.warnings
  };
}

function compareSelection(left, right) {
  if (left.eligible !== right.eligible) return left.eligible ? -1 : 1;
  if (left.metricAvailable !== right.metricAvailable) return left.metricAvailable ? -1 : 1;
  if (left.objectiveValue !== right.objectiveValue) return (right.objectiveValue ?? -Infinity) - (left.objectiveValue ?? -Infinity);
  return parametersKey(left.parameters).localeCompare(parametersKey(right.parameters));
}

function leaderboard(evaluations, spec) {
  return evaluations.map(item => selectionEntry(item, spec)).sort(compareSelection).map((item, index) => ({ ...item, rank: index + 1 }));
}

function rangeMetadata(bars, parentHash) {
  const snapshot = createMarketDataSnapshot(bars, {
    symbol: bars[0].symbol,
    timeframe: bars[0].timeframe,
    createdAt: '1970-01-01T00:00:00.000Z'
  });
  return {
    parentSnapshotHash: parentHash,
    rangeHash: snapshot.hash,
    firstTimestamp: bars[0].timestamp,
    lastTimestamp: bars.at(-1).timestamp,
    barCount: bars.length
  };
}

function warningScopeForEvaluation(role, fold, candidateIndex) {
  if (role === 'sweep-candidate') return { kind: 'individual-candidate', candidateIndex };
  if (role === 'selected-stress') return { kind: 'selected-cost-stress', candidateIndex };
  if (role === 'training-candidate') return { kind: 'fold-training-candidate', fold, candidateIndex };
  if (role === 'validation-selected') return { kind: 'fold-validation', fold, candidateIndex };
  if (role === 'validation-stress') return { kind: 'fold-cost-stress', fold, candidateIndex };
  if (role === 'locked-test') return { kind: 'locked-test', candidateIndex };
  if (role === 'locked-test-stress') return { kind: 'locked-test-cost-stress', candidateIndex };
  return { kind: 'individual-evaluation', role, fold, candidateIndex };
}

function scopeWarnings(warnings, scope) {
  return (warnings || []).map(warning => ({ ...warning, scope: { ...scope } }));
}

function warningsByCode(warnings) {
  const seen = new Set();
  return warnings.filter(item => {
    const key = `${item.code}:${JSON.stringify(item.scope || {})}:${JSON.stringify(item.evidence || {})}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function neighborResults(selected, board, dimensions) {
  if (!selected || dimensions.length > 2) return [];
  const selectedIndexes = dimensions.map(item => item.values.findIndex(value => value === selected.parameters[item.name]));
  return board.filter(item => item.evaluationId !== selected.evaluationId).filter(item => {
    const indexes = dimensions.map(dimension => dimension.values.findIndex(value => value === item.parameters[dimension.name]));
    return indexes.reduce((distance, value, index) => distance + Math.abs(value - selectedIndexes[index]), 0) === 1;
  }).map(item => ({
    parameters: item.parameters,
    objectiveValue: item.objectiveValue,
    eligible: item.eligible,
    rank: item.rank
  }));
}

function aggregateFoldEvaluations(evaluations, spec, scopeKind = 'aggregate-out-of-sample') {
  const equityHistory = [{ timestamp: 'aggregate-start', equity: spec.startingCash, drawdown: 0 }];
  let equity = spec.startingCash;
  let peakEquity = spec.startingCash;
  const positionHistory = [];
  const fills = [];
  const roundTrips = [];
  let benchmarkGrowth = 1;
  let totalFees = 0;
  let totalSlippage = 0;
  for (const evaluation of evaluations) {
    for (const item of evaluation.histories.returns) {
      if (Number.isFinite(item.return)) equity *= 1 + item.return;
      peakEquity = Math.max(peakEquity, equity);
      equityHistory.push({
        timestamp: `${evaluation.id}:${item.timestamp}`,
        equity,
        drawdown: peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0
      });
    }
    positionHistory.push(...evaluation.histories.positions);
    fills.push(...evaluation.fills);
    roundTrips.push(...evaluation.roundTrips);
    benchmarkGrowth *= 1 + evaluation.metrics.buyAndHoldReturn;
    totalFees += evaluation.metrics.totalFees;
    totalSlippage += evaluation.metrics.modeledSlippage;
  }
  const result = calculatePerformanceMetrics({
    equityHistory,
    positionHistory,
    fills,
    completedRoundTrips: roundTrips,
    startingCash: spec.startingCash,
    benchmark: { totalReturn: benchmarkGrowth - 1 },
    totalFees,
    totalSlippage,
    timeframe: spec.marketData.timeframe,
    riskFreeRate: spec.riskFreeRate
  });
  return {
    method: 'compound chronological non-overlapping fold return histories; recompute metrics on the stitched return path',
    metrics: result.metrics,
    warnings: scopeWarnings(result.warnings, { kind: scopeKind }),
    histories: { equity: equityHistory, returns: result.returns }
  };
}

function selectedParameterStability(folds) {
  const counts = new Map();
  for (const fold of folds) {
    const key = parametersKey(fold.selectedParameters);
    const current = counts.get(key) || { parameters: fold.selectedParameters, count: 0, validationValues: [] };
    current.count += 1;
    if (Number.isFinite(fold.validation.objectiveValue)) current.validationValues.push(fold.validation.objectiveValue);
    counts.set(key, current);
  }
  const selections = [...counts.values()].map(item => ({
    parameters: item.parameters,
    count: item.count,
    share: item.count / folds.length,
    meanValidationObjective: item.validationValues.length
      ? item.validationValues.reduce((sum, value) => sum + value, 0) / item.validationValues.length
      : null
  })).sort((left, right) => right.count - left.count
    || (right.meanValidationObjective ?? -Infinity) - (left.meanValidationObjective ?? -Infinity)
    || parametersKey(left.parameters).localeCompare(parametersKey(right.parameters)));
  return {
    uniqueSelections: selections.length,
    dominantShare: selections[0]?.share || 0,
    selections,
    finalParameters: selections[0]?.parameters || null,
    method: 'most frequently selected fold parameters; ties use mean validation objective then canonical parameter order'
  };
}

function runExperiment({ spec, compiled, bars, onProgress = () => {}, onEvaluation = () => {}, shouldCancel = () => false, engine = new ReferenceBacktestEngine() }) {
  if (spec.marketData.hash == null || bars.length !== spec.marketData.barCount) throw new Error('Experiment bars do not match the declared snapshot metadata');
  let completed = 0;
  let sequence = 0;
  const evaluations = [];
  const notify = current => onProgress({
    completedEvaluations: completed,
    totalEvaluations: spec.workload.totalEvaluations,
    percentage: spec.workload.totalEvaluations ? Math.round(completed / spec.workload.totalEvaluations * 10_000) / 100 : 100,
    current
  });
  const evaluate = ({ parameters, selectedBars, profile, role, fold = null, candidateIndex = null }) => {
    if (shouldCancel()) throw new ExperimentCancelledError();
    notify({ role, fold, candidateIndex, parameters });
    const result = engine.run({
      compiledStrategy: compiled,
      parameters,
      bars: selectedBars,
      startingCash: spec.startingCash,
      executionProfile: profile,
      riskFreeRate: spec.riskFreeRate
    });
    sequence += 1;
    const evaluation = {
      contract: 'ExperimentEvaluation',
      version: 1,
      id: `eval_${String(sequence).padStart(5, '0')}`,
      sequence,
      role,
      fold,
      candidateIndex,
      parameters,
      executionProfile: result.executionProfile,
      data: rangeMetadata(selectedBars, spec.marketData.hash),
      objectiveMetric: spec.objective.metric,
      objectiveValue: Number.isFinite(result.metrics[spec.objective.metric]) ? result.metrics[spec.objective.metric] : null,
      metrics: result.metrics,
      warnings: scopeWarnings(result.warnings, warningScopeForEvaluation(role, fold, candidateIndex)),
      benchmark: result.benchmark,
      fills: result.fills,
      roundTrips: result.roundTrips,
      histories: result.histories
    };
    evaluations.push(evaluation);
    onEvaluation(evaluation);
    completed += 1;
    notify({ role, fold, candidateIndex, parameters });
    return evaluation;
  };

  if (spec.type === 'parameter-sweep') {
    const candidates = spec.candidates.map((parameters, candidateIndex) => evaluate({
      parameters,
      selectedBars: bars,
      profile: spec.executionProfiles.selection,
      role: 'sweep-candidate',
      candidateIndex
    }));
    const board = leaderboard(candidates, spec);
    const selected = board[0];
    let stress = null;
    if (spec.workload.totalEvaluations > candidates.length) {
      stress = evaluate({
        parameters: selected.parameters,
        selectedBars: bars,
        profile: spec.executionProfiles.stress,
        role: 'selected-stress',
        candidateIndex: selected.candidateIndex
      });
    }
    const selectedEvaluation = candidates.find(item => item.id === selected.evaluationId);
    const warnings = [
      { code: 'NO_OUT_OF_SAMPLE_VALIDATION', message: 'All candidates were compared on the same in-sample period; this is not out-of-sample evidence.', scope: { kind: 'experiment-protocol' }, evidence: { candidateCount: candidates.length } },
      { code: 'NO_LOCKED_TEST_PERIOD', message: 'No untouched final test period was reserved.', scope: { kind: 'experiment-protocol' }, evidence: { lockedTestBars: 0 } },
      ...scopeWarnings(selectedEvaluation?.warnings, { kind: 'selected-result', candidateIndex: selected.candidateIndex, evaluationId: selected.evaluationId })
    ];
    if (!selected.eligible) warnings.push({ code: 'NO_ELIGIBLE_CANDIDATE', message: 'No candidate had an available objective while satisfying every constraint; deterministic fallback ordering was used.', scope: { kind: 'selected-result', candidateIndex: selected.candidateIndex, evaluationId: selected.evaluationId }, evidence: { constraints: spec.constraints } });
    if (stress && selected.metrics.totalReturn > 0 && stress.metrics.totalReturn <= 0) warnings.push({
      code: 'PERFORMANCE_DISAPPEARS_UNDER_CONSERVATIVE_COSTS',
      message: 'The selected candidate historical return is positive under selection costs and non-positive under conservative costs.',
      scope: { kind: 'selected-cost-stress', candidateIndex: selected.candidateIndex },
      evidence: { baselineReturn: selected.metrics.totalReturn, conservativeReturn: stress.metrics.totalReturn }
    });
    return {
      contract: 'ExperimentResult',
      version: 1,
      experimentSpecId: spec.id,
      experimentSpecHash: spec.hash,
      type: spec.type,
      objective: spec.objective,
      workload: spec.workload,
      leaderboard: board,
      selected: { ...selected, histories: selectedEvaluation?.histories || null },
      neighboringParameterPerformance: neighborResults(selected, board, spec.searchSpace.dimensions),
      folds: [],
      outOfSample: null,
      lockedTest: null,
      costComparison: stress ? { selection: selected.metrics, conservative: stress.metrics } : null,
      warnings: warningsByCode(warnings),
      evaluations
    };
  }

  const folds = [];
  const validationEvaluations = [];
  const stressEvaluations = [];
  const windows = walkForwardWindows(bars.length, spec.validation);
  for (const window of windows) {
    const trainingBars = bars.slice(window.trainingStart, window.trainingEnd);
    const validationBars = bars.slice(window.validationStart, window.validationEnd);
    const training = spec.candidates.map((parameters, candidateIndex) => evaluate({
      parameters,
      selectedBars: trainingBars,
      profile: spec.executionProfiles.selection,
      role: 'training-candidate',
      fold: window.fold,
      candidateIndex
    }));
    const trainingBoard = leaderboard(training, spec);
    const selected = trainingBoard[0];
    const validation = evaluate({
      parameters: selected.parameters,
      selectedBars: validationBars,
      profile: spec.executionProfiles.selection,
      role: 'validation-selected',
      fold: window.fold,
      candidateIndex: selected.candidateIndex
    });
    validationEvaluations.push(validation);
    let stress = null;
    if (JSON.stringify(spec.executionProfiles.selection) !== JSON.stringify(spec.executionProfiles.stress)) {
      stress = evaluate({
        parameters: selected.parameters,
        selectedBars: validationBars,
        profile: spec.executionProfiles.stress,
        role: 'validation-stress',
        fold: window.fold,
        candidateIndex: selected.candidateIndex
      });
      stressEvaluations.push(stress);
    }
    const trainingObjective = selected.objectiveValue;
    const validationObjective = validation.objectiveValue;
    folds.push({
      fold: window.fold,
      windows: {
        training: training[0].data,
        validation: validation.data
      },
      selectedParameters: selected.parameters,
      selectedCandidateIndex: selected.candidateIndex,
      selectionFallback: !selected.eligible,
      eligibleCandidateCount: trainingBoard.filter(item => item.eligible).length,
      training: { objectiveValue: trainingObjective, metrics: selected.metrics, leaderboard: trainingBoard },
      validation: { objectiveValue: validationObjective, metrics: validation.metrics, warnings: validation.warnings },
      conservative: stress ? { objectiveValue: stress.objectiveValue, metrics: stress.metrics, warnings: stress.warnings } : null,
      degradation: {
        absolute: Number.isFinite(trainingObjective) && Number.isFinite(validationObjective) ? validationObjective - trainingObjective : null,
        relative: Number.isFinite(trainingObjective) && Number.isFinite(validationObjective) && Math.abs(trainingObjective) > 1e-12
          ? (validationObjective - trainingObjective) / Math.abs(trainingObjective)
          : null
      }
    });
  }
  const stability = selectedParameterStability(folds);
  const outOfSample = aggregateFoldEvaluations(validationEvaluations, spec, 'aggregate-out-of-sample');
  const conservativeOutOfSample = stressEvaluations.length ? aggregateFoldEvaluations(stressEvaluations, spec, 'aggregate-cost-stress') : null;
  let lockedTest = null;
  if (spec.validation.lockedTestBars > 0) {
    const testBars = bars.slice(bars.length - spec.validation.lockedTestBars);
    const baseline = evaluate({
      parameters: stability.finalParameters,
      selectedBars: testBars,
      profile: spec.executionProfiles.selection,
      role: 'locked-test',
      candidateIndex: spec.candidates.findIndex(item => parametersKey(item) === parametersKey(stability.finalParameters))
    });
    const stress = JSON.stringify(spec.executionProfiles.selection) !== JSON.stringify(spec.executionProfiles.stress)
      ? evaluate({
        parameters: stability.finalParameters,
        selectedBars: testBars,
        profile: spec.executionProfiles.stress,
        role: 'locked-test-stress',
        candidateIndex: spec.candidates.findIndex(item => parametersKey(item) === parametersKey(stability.finalParameters))
      })
      : null;
    lockedTest = {
      parameters: stability.finalParameters,
      selectionMethod: stability.method,
      data: baseline.data,
      metrics: baseline.metrics,
      warnings: baseline.warnings,
      conservativeMetrics: stress?.metrics || null
    };
  }
  const candidateSummary = spec.candidates.map((parameters, candidateIndex) => {
    const entries = folds.map(fold => fold.training.leaderboard.find(item => item.candidateIndex === candidateIndex));
    const values = entries.map(item => item.objectiveValue).filter(Number.isFinite);
    return {
      candidateIndex,
      parameters,
      meanTrainingObjective: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
      selectedFoldCount: folds.filter(fold => fold.selectedCandidateIndex === candidateIndex).length,
      eligibleFoldCount: entries.filter(item => item.eligible).length
    };
  }).sort((left, right) => (right.meanTrainingObjective ?? -Infinity) - (left.meanTrainingObjective ?? -Infinity)
    || parametersKey(left.parameters).localeCompare(parametersKey(right.parameters))).map((item, index) => ({ ...item, rank: index + 1 }));
  const warnings = [
    ...outOfSample.warnings,
    ...folds.flatMap(fold => fold.validation.warnings),
    ...(lockedTest?.warnings || [])
  ];
  for (const fold of folds.filter(item => item.selectionFallback)) warnings.push({
    code: 'NO_ELIGIBLE_CANDIDATE',
    message: 'A fold had no candidate with an available objective that satisfied every constraint; deterministic fallback ordering was used.',
    scope: { kind: 'fold-selection', fold: fold.fold },
    evidence: { fold: fold.fold, constraints: spec.constraints }
  });
  if (!lockedTest) warnings.push({ code: 'NO_LOCKED_TEST_PERIOD', message: 'Walk-forward validation has no untouched final test period.', scope: { kind: 'experiment-protocol' }, evidence: { lockedTestBars: 0 } });
  if (folds.length < 3) warnings.push({ code: 'TOO_FEW_WALK_FORWARD_FOLDS', message: 'Fewer than three out-of-sample folds make fold stability difficult to assess.', scope: { kind: 'aggregate-out-of-sample' }, evidence: { foldCount: folds.length } });
  if (stability.dominantShare < 0.6) warnings.push({ code: 'UNSTABLE_SELECTED_PARAMETERS', message: 'Selected parameters change substantially across folds.', scope: { kind: 'aggregate-out-of-sample' }, evidence: { uniqueSelections: stability.uniqueSelections, dominantShare: stability.dominantShare } });
  const degradationValues = folds.map(fold => fold.degradation.relative).filter(Number.isFinite);
  const meanDegradation = degradationValues.length ? degradationValues.reduce((sum, value) => sum + value, 0) / degradationValues.length : null;
  if (meanDegradation != null && meanDegradation < -0.5) warnings.push({ code: 'LARGE_TRAIN_VALIDATION_DEGRADATION', message: 'The objective degrades by more than 50% on average from training to the next validation window.', scope: { kind: 'aggregate-out-of-sample' }, evidence: { meanRelativeDegradation: meanDegradation } });
  if (conservativeOutOfSample && outOfSample.metrics.totalReturn > 0 && conservativeOutOfSample.metrics.totalReturn <= 0) warnings.push({
    code: 'PERFORMANCE_DISAPPEARS_UNDER_CONSERVATIVE_COSTS',
    message: 'Aggregated out-of-sample return is positive under selection costs and non-positive under conservative costs.',
    scope: { kind: 'aggregate-cost-stress' },
    evidence: { baselineReturn: outOfSample.metrics.totalReturn, conservativeReturn: conservativeOutOfSample.metrics.totalReturn }
  });
  const absoluteFoldReturns = folds.map(fold => Math.abs(fold.validation.metrics.totalReturn));
  const absoluteTotal = absoluteFoldReturns.reduce((sum, value) => sum + value, 0);
  const largestShare = absoluteTotal > 0 ? Math.max(...absoluteFoldReturns) / absoluteTotal : 0;
  if (largestShare > 0.7) warnings.push({ code: 'RESULT_DEPENDS_ON_ONE_FOLD', message: 'More than 70% of absolute fold return magnitude comes from one validation fold.', scope: { kind: 'aggregate-out-of-sample' }, evidence: { largestFoldShare: largestShare } });
  return {
    contract: 'ExperimentResult',
    version: 1,
    experimentSpecId: spec.id,
    experimentSpecHash: spec.hash,
    type: spec.type,
    objective: spec.objective,
    workload: spec.workload,
    leaderboard: candidateSummary,
    selected: { parameters: stability.finalParameters, method: stability.method },
    neighboringParameterPerformance: [],
    folds,
    parameterStability: stability,
    outOfSample,
    lockedTest,
    costComparison: conservativeOutOfSample ? { selection: outOfSample.metrics, conservative: conservativeOutOfSample.metrics } : null,
    warnings: warningsByCode(warnings),
    evaluations
  };
}

module.exports = {
  ExperimentCancelledError,
  aggregateFoldEvaluations,
  compareSelection,
  eligibility,
  leaderboard,
  parametersKey,
  runExperiment,
  scopeWarnings,
  selectedParameterStability
};
