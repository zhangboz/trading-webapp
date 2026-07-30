'use strict';

const { ReferenceBacktestEngine } = require('./backtestEngine');
const { calculatePerformanceMetrics } = require('./performanceMetrics');
const { hashObject } = require('./experimentSpec');
const { alignPanelSeries, panelWalkForwardWindows } = require('./panelExperimentSpec');

class PanelExperimentCancelledError extends Error {
  constructor() {
    super('Panel experiment cancelled between member evaluations');
    this.name = 'PanelExperimentCancelledError';
    this.apiCode = 'PANEL_EXPERIMENT_CANCELLED';
  }
}

function round(value, digits = 8) {
  return Number(Number(value).toFixed(digits));
}

function parametersKey(parameters) {
  return JSON.stringify(
    Object.keys(parameters || {}).sort().map(name => [name, parameters[name]])
  );
}

function median(values) {
  const finite = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (!finite.length) return null;
  const middle = Math.floor(finite.length / 2);
  return finite.length % 2
    ? finite[middle]
    : (finite[middle - 1] + finite[middle]) / 2;
}

function benchmarkVerdict(excessReturn) {
  if (!Number.isFinite(excessReturn)) return 'unavailable';
  if (excessReturn > 1e-12) return 'beat';
  if (excessReturn < -1e-12) return 'underperformed';
  return 'matched';
}

function compactMetrics(metrics) {
  return {
    totalReturn: metrics.totalReturn,
    buyAndHoldReturn: metrics.buyAndHoldReturn,
    excessReturn: metrics.excessReturn,
    annualizedReturn: metrics.annualizedReturn,
    maximumDrawdown: metrics.maximumDrawdown,
    sharpeRatio: metrics.sharpeRatio,
    completedRoundTrips: metrics.completedRoundTrips,
    exposurePercentage: metrics.exposurePercentage,
    turnover: metrics.turnover,
    totalFees: metrics.totalFees,
    modeledSlippage: metrics.modeledSlippage,
    returnObservationCount: metrics.returnObservationCount
  };
}

function panelEvidence(memberRows, categoryOrder) {
  const categories = categoryOrder.map(category => {
    const members = memberRows.filter(item => item.category === category);
    const benchmarkWinCount = members.filter(item => item.metrics.excessReturn > 0).length;
    return {
      category,
      memberCount: members.length,
      medianTotalReturn: median(members.map(item => item.metrics.totalReturn)),
      medianBenchmarkReturn: median(members.map(item => item.metrics.buyAndHoldReturn)),
      medianExcessReturn: median(members.map(item => item.metrics.excessReturn)),
      benchmarkWinCount,
      benchmarkWinShare: members.length ? benchmarkWinCount / members.length : 0,
      medianMaximumDrawdown: median(members.map(item => item.metrics.maximumDrawdown)),
      medianSharpeRatio: median(members.map(item => item.metrics.sharpeRatio)),
      totalCompletedRoundTrips: members.reduce(
        (sum, item) => sum + (item.metrics.completedRoundTrips || 0),
        0
      )
    };
  });
  const benchmarkWinCount = memberRows.filter(item => item.metrics.excessReturn > 0).length;
  const categoryWinCount = categories.filter(item => item.medianExcessReturn > 0).length;
  const panel = {
    evidenceType: 'cross-sectional-member-panel',
    interpretation: 'Category medians and breadth summarize separate member backtests; they are not portfolio returns.',
    memberCount: memberRows.length,
    categoryCount: categories.length,
    categoryBalancedMedianTotalReturn: median(categories.map(item => item.medianTotalReturn)),
    categoryBalancedMedianBenchmarkReturn: median(categories.map(item => item.medianBenchmarkReturn)),
    categoryBalancedMedianExcessReturn: median(categories.map(item => item.medianExcessReturn)),
    benchmarkWinCount,
    benchmarkWinShare: memberRows.length ? benchmarkWinCount / memberRows.length : 0,
    categoryWinCount,
    categoryWinShare: categories.length ? categoryWinCount / categories.length : 0,
    medianMaximumDrawdown: median(categories.map(item => item.medianMaximumDrawdown)),
    worstMaximumDrawdown: Math.max(
      0,
      ...memberRows.map(item => item.metrics.maximumDrawdown).filter(Number.isFinite)
    ),
    medianSharpeRatio: median(categories.map(item => item.medianSharpeRatio)),
    totalCompletedRoundTrips: memberRows.reduce(
      (sum, item) => sum + (item.metrics.completedRoundTrips || 0),
      0
    )
  };
  return {
    panel: Object.fromEntries(
      Object.entries(panel).map(([key, value]) => [key, Number.isFinite(value) ? round(value) : value])
    ),
    categories: categories.map(item => Object.fromEntries(
      Object.entries(item).map(([key, value]) => [key, Number.isFinite(value) ? round(value) : value])
    ))
  };
}

function compareCandidates(left, right) {
  const leftScore = left.panel.categoryBalancedMedianExcessReturn;
  const rightScore = right.panel.categoryBalancedMedianExcessReturn;
  const leftAvailable = Number.isFinite(leftScore);
  const rightAvailable = Number.isFinite(rightScore);
  if (leftAvailable !== rightAvailable) return leftAvailable ? -1 : 1;
  if (leftScore !== rightScore) return (rightScore ?? -Infinity) - (leftScore ?? -Infinity);
  if (left.panel.benchmarkWinCount !== right.panel.benchmarkWinCount) {
    return right.panel.benchmarkWinCount - left.panel.benchmarkWinCount;
  }
  if (left.panel.medianMaximumDrawdown !== right.panel.medianMaximumDrawdown) {
    return (left.panel.medianMaximumDrawdown ?? Infinity)
      - (right.panel.medianMaximumDrawdown ?? Infinity);
  }
  return parametersKey(left.parameters).localeCompare(parametersKey(right.parameters));
}

function scopeWarnings(warnings, scope) {
  return (warnings || []).map(warning => ({ ...warning, scope: { ...scope } }));
}

function uniqueWarnings(warnings) {
  const seen = new Set();
  return warnings.filter(warning => {
    const key = `${warning.code}:${JSON.stringify(warning.scope || {})}:${JSON.stringify(warning.evidence || {})}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function rangeEvidence(member, bars) {
  return {
    snapshotId: member.snapshotId,
    parentSnapshotHash: member.hash,
    rangeHash: hashObject(bars.map(bar => ({
      timestamp: bar.timestamp,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume ?? null
    }))),
    firstTimestamp: bars[0].timestamp,
    lastTimestamp: bars.at(-1).timestamp,
    barCount: bars.length
  };
}

function publicMemberEvaluation(evaluation) {
  return {
    id: evaluation.id,
    sequence: evaluation.sequence,
    role: evaluation.role,
    fold: evaluation.fold,
    candidateIndex: evaluation.candidateIndex,
    symbol: evaluation.symbol,
    category: evaluation.category,
    parameters: evaluation.parameters,
    executionProfile: evaluation.executionProfile,
    data: evaluation.data,
    metrics: compactMetrics(evaluation.result.metrics),
    benchmarkVerdict: benchmarkVerdict(evaluation.result.metrics.excessReturn),
    warnings: evaluation.warnings,
    evidenceHash: evaluation.evidenceHash
  };
}

function memberRowsFromEvaluations(evaluations) {
  return evaluations.map(evaluation => ({
    symbol: evaluation.symbol,
    category: evaluation.category,
    metrics: compactMetrics(evaluation.result.metrics),
    benchmarkVerdict: benchmarkVerdict(evaluation.result.metrics.excessReturn),
    warnings: evaluation.warnings,
    evaluationId: evaluation.id,
    evidenceHash: evaluation.evidenceHash
  }));
}

function stitchMemberEvaluations(evaluations, spec, symbol, category, scopeKind) {
  const equityHistory = [{ timestamp: 'panel-aggregate-start', equity: spec.startingCash, drawdown: 0 }];
  const positionHistory = [];
  const fills = [];
  const roundTrips = [];
  let equity = spec.startingCash;
  let peak = spec.startingCash;
  let benchmarkGrowth = 1;
  let totalFees = 0;
  let totalSlippage = 0;
  for (const evaluation of evaluations) {
    for (const item of evaluation.result.histories.returns || []) {
      if (!Number.isFinite(item.return)) continue;
      equity *= 1 + item.return;
      peak = Math.max(peak, equity);
      equityHistory.push({
        timestamp: `${evaluation.fold}:${item.timestamp}`,
        equity,
        drawdown: peak > 0 ? (peak - equity) / peak : 0
      });
    }
    positionHistory.push(...(evaluation.result.histories.positions || []));
    fills.push(...(evaluation.result.fills || []));
    roundTrips.push(...(evaluation.result.roundTrips || []));
    benchmarkGrowth *= 1 + evaluation.result.metrics.buyAndHoldReturn;
    totalFees += evaluation.result.metrics.totalFees || 0;
    totalSlippage += evaluation.result.metrics.modeledSlippage || 0;
  }
  const performance = calculatePerformanceMetrics({
    equityHistory,
    positionHistory,
    fills,
    completedRoundTrips: roundTrips,
    startingCash: spec.startingCash,
    benchmark: { totalReturn: benchmarkGrowth - 1 },
    totalFees,
    totalSlippage,
    timeframe: '1d',
    riskFreeRate: spec.riskFreeRate
  });
  return {
    symbol,
    category,
    metrics: compactMetrics(performance.metrics),
    benchmarkVerdict: benchmarkVerdict(performance.metrics.excessReturn),
    foldCount: evaluations.length,
    warnings: scopeWarnings(performance.warnings, { kind: scopeKind, symbol }),
    foldEvidenceHashes: evaluations.map(item => item.evidenceHash),
    evidenceHash: hashObject({
      symbol,
      category,
      metrics: compactMetrics(performance.metrics),
      foldEvidenceHashes: evaluations.map(item => item.evidenceHash)
    })
  };
}

function aggregateMemberPanel(evaluations, spec, categoryOrder, scopeKind) {
  const members = spec.universe.members.map(member => stitchMemberEvaluations(
    evaluations.filter(item => item.symbol === member.symbol),
    spec,
    member.symbol,
    member.category,
    scopeKind
  ));
  const evidence = panelEvidence(members, categoryOrder);
  return {
    method: 'Compound each member across chronological non-overlapping folds, then summarize member evidence with equal category weight.',
    interpretation: 'The panel metrics are not returns from an investable portfolio.',
    ...evidence,
    members
  };
}

function parameterStability(folds) {
  const groups = new Map();
  for (const fold of folds) {
    const key = parametersKey(fold.selectedParameters);
    const group = groups.get(key) || {
      parameters: fold.selectedParameters,
      count: 0,
      validationScores: []
    };
    group.count += 1;
    const score = fold.validation.panel.categoryBalancedMedianExcessReturn;
    if (Number.isFinite(score)) group.validationScores.push(score);
    groups.set(key, group);
  }
  const selections = [...groups.values()].map(item => ({
    parameters: item.parameters,
    count: item.count,
    share: item.count / folds.length,
    medianValidationScore: median(item.validationScores)
  })).sort((left, right) => right.count - left.count
    || (right.medianValidationScore ?? -Infinity) - (left.medianValidationScore ?? -Infinity)
    || parametersKey(left.parameters).localeCompare(parametersKey(right.parameters)));
  return {
    method: 'Most fold selections; ties use median validation panel score, then canonical parameter order.',
    uniqueSelections: selections.length,
    dominantShare: selections[0]?.share || 0,
    finalParameters: selections[0]?.parameters || null,
    selections
  };
}

function panelWarnings({ spec, folds, stability, outOfSample, conservativeOutOfSample, lockedTest }) {
  const warnings = [{
    code: 'PANEL_EVIDENCE_IS_NOT_PORTFOLIO_PERFORMANCE',
    message: 'Category medians and benchmark breadth summarize separate member backtests and must not be interpreted as an investable portfolio return.',
    scope: { kind: 'research-protocol' },
    evidence: { memberCount: spec.workload.memberCount, categoryCount: spec.workload.categoryCount }
  }];
  if (spec.workload.candidateCount > 1) warnings.push({
    code: 'MULTIPLE_PARAMETER_CANDIDATES_TESTED',
    message: 'Selecting among multiple candidates increases the risk of selection bias even with walk-forward validation.',
    scope: { kind: 'research-protocol' },
    evidence: { candidateCount: spec.workload.candidateCount }
  });
  if (folds.length < 3) warnings.push({
    code: 'TOO_FEW_PANEL_FOLDS',
    message: 'Fewer than three panel folds provide weak evidence about parameter stability.',
    scope: { kind: 'out-of-sample-panel' },
    evidence: { foldCount: folds.length }
  });
  if (stability.dominantShare < 0.6) warnings.push({
    code: 'UNSTABLE_PANEL_PARAMETERS',
    message: 'No parameter set was selected in at least 60% of walk-forward folds.',
    scope: { kind: 'out-of-sample-panel' },
    evidence: {
      uniqueSelections: stability.uniqueSelections,
      dominantShare: stability.dominantShare
    }
  });
  if (outOfSample.panel.benchmarkWinShare <= 0.5) warnings.push({
    code: 'LOW_CROSS_ASSET_BENCHMARK_BREADTH',
    message: 'The strategy failed to beat member buy-and-hold benchmarks across a majority of the universe.',
    scope: { kind: 'out-of-sample-panel' },
    evidence: {
      benchmarkWinCount: outOfSample.panel.benchmarkWinCount,
      memberCount: outOfSample.panel.memberCount
    }
  });
  if (outOfSample.panel.categoryWinShare <= 0.5) warnings.push({
    code: 'LOW_CATEGORY_BREADTH',
    message: 'Positive median excess return was not observed across a majority of categories.',
    scope: { kind: 'out-of-sample-panel' },
    evidence: {
      categoryWinCount: outOfSample.panel.categoryWinCount,
      categoryCount: outOfSample.panel.categoryCount
    }
  });
  if (conservativeOutOfSample
    && outOfSample.panel.categoryBalancedMedianExcessReturn > 0
    && conservativeOutOfSample.panel.categoryBalancedMedianExcessReturn <= 0) {
    warnings.push({
      code: 'PANEL_EDGE_DISAPPEARS_UNDER_CONSERVATIVE_COSTS',
      message: 'Positive category-balanced median excess return becomes non-positive under conservative costs.',
      scope: { kind: 'cost-stress-panel' },
      evidence: {
        selection: outOfSample.panel.categoryBalancedMedianExcessReturn,
        conservative: conservativeOutOfSample.panel.categoryBalancedMedianExcessReturn
      }
    });
  }
  if (lockedTest.panel.categoryBalancedMedianExcessReturn <= 0) warnings.push({
    code: 'LOCKED_PANEL_UNDERPERFORMS_BENCHMARKS',
    message: 'The category-balanced median member result underperformed buy-and-hold in the locked test.',
    scope: { kind: 'locked-test-panel' },
    evidence: {
      categoryBalancedMedianExcessReturn: lockedTest.panel.categoryBalancedMedianExcessReturn,
      benchmarkWinCount: lockedTest.panel.benchmarkWinCount,
      memberCount: lockedTest.panel.memberCount
    }
  });
  if (spec.cashProxy.mode === 'risk-context-only') warnings.push({
    code: 'CASH_PROXY_NOT_ACCRUED',
    message: 'The support cash proxy is evidence context only; strategy cash balances continue to earn zero in the reference engine.',
    scope: { kind: 'model-assumption' },
    evidence: { supportSymbol: spec.cashProxy.supportSymbol }
  });
  for (const member of outOfSample.members.filter(item => item.metrics.completedRoundTrips < 5)) {
    warnings.push({
      code: 'LOW_MEMBER_TRADE_COUNT',
      message: `${member.symbol} has fewer than five completed round trips across stitched validation folds.`,
      scope: { kind: 'out-of-sample-member', symbol: member.symbol },
      evidence: { completedRoundTrips: member.metrics.completedRoundTrips }
    });
  }
  return warnings;
}

function runPanelExperiment({
  spec,
  compiled,
  series,
  engine = new ReferenceBacktestEngine(),
  onProgress = () => {},
  onEvaluation = () => {},
  shouldCancel = () => false
}) {
  if (!spec || spec.contract !== 'PanelWalkForwardSpec') {
    throw new TypeError('A PanelWalkForwardSpec is required');
  }
  const aligned = alignPanelSeries(series, spec.universe.members);
  if (aligned.metadata.timestampHash !== spec.commonSessions.timestampHash
    || aligned.metadata.commonBarCount !== spec.commonSessions.commonBarCount) {
    const error = new Error('Panel series do not match the exact common sessions frozen in the spec');
    error.apiCode = 'PANEL_COMMON_SESSIONS_CHANGED';
    throw error;
  }
  let completed = 0;
  let sequence = 0;
  const evaluations = [];
  const categoryOrder = spec.universe.categories;
  const notify = current => onProgress({
    completedEvaluations: completed,
    totalEvaluations: spec.workload.totalEvaluations,
    percentage: spec.workload.totalEvaluations
      ? round(completed / spec.workload.totalEvaluations * 100, 2)
      : 100,
    current
  });
  const evaluate = ({
    member,
    bars,
    parameters,
    executionProfile,
    role,
    fold,
    candidateIndex
  }) => {
    if (shouldCancel()) throw new PanelExperimentCancelledError();
    notify({ role, fold, candidateIndex, symbol: member.symbol, parameters });
    const result = engine.run({
      compiledStrategy: compiled,
      parameters,
      bars,
      startingCash: spec.startingCash,
      executionProfile,
      riskFreeRate: spec.riskFreeRate
    });
    sequence += 1;
    const data = rangeEvidence(member, bars);
    const evidenceHash = hashObject({
      experimentSpecHash: spec.hash,
      sequence,
      role,
      fold,
      candidateIndex,
      symbol: member.symbol,
      parameters,
      executionProfile: result.executionProfile,
      data,
      metrics: compactMetrics(result.metrics)
    });
    const evaluation = {
      id: `panel_eval_${String(sequence).padStart(5, '0')}`,
      sequence,
      role,
      fold,
      candidateIndex,
      symbol: member.symbol,
      category: member.category,
      parameters,
      executionProfile: result.executionProfile,
      data,
      warnings: scopeWarnings(result.warnings, {
        kind: 'panel-member-evaluation',
        role,
        fold,
        candidateIndex,
        symbol: member.symbol
      }),
      evidenceHash,
      result
    };
    const publicEvaluation = publicMemberEvaluation(evaluation);
    evaluations.push(publicEvaluation);
    onEvaluation(publicEvaluation);
    completed += 1;
    notify({ role, fold, candidateIndex, symbol: member.symbol, parameters });
    return evaluation;
  };
  const evaluatePanel = ({
    parameters,
    executionProfile,
    role,
    fold,
    candidateIndex,
    start,
    end
  }) => {
    const memberEvaluations = spec.universe.members.map(member => evaluate({
      member,
      bars: aligned.barsBySymbol[member.symbol].slice(start, end),
      parameters,
      executionProfile,
      role,
      fold,
      candidateIndex
    }));
    const members = memberRowsFromEvaluations(memberEvaluations);
    return { ...panelEvidence(members, categoryOrder), members, memberEvaluations };
  };

  const folds = [];
  const baselineValidationEvaluations = [];
  const stressValidationEvaluations = [];
  const stressEnabled = JSON.stringify(spec.executionProfiles.selection)
    !== JSON.stringify(spec.executionProfiles.stress);
  const windows = panelWalkForwardWindows(aligned.timestamps.length, spec.validation);
  for (const window of windows) {
    const candidatePanels = spec.candidates.map((parameters, candidateIndex) => {
      const evidence = evaluatePanel({
        parameters,
        executionProfile: spec.executionProfiles.selection,
        role: 'panel-training-member',
        fold: window.fold,
        candidateIndex,
        start: window.trainingStart,
        end: window.trainingEnd
      });
      return {
        candidateIndex,
        parameters,
        panel: evidence.panel,
        categories: evidence.categories,
        members: evidence.members
      };
    });
    const board = candidatePanels.sort(compareCandidates).map((item, index) => ({
      ...item,
      rank: index + 1
    }));
    const selected = board[0];
    const validation = evaluatePanel({
      parameters: selected.parameters,
      executionProfile: spec.executionProfiles.selection,
      role: 'panel-validation-member',
      fold: window.fold,
      candidateIndex: selected.candidateIndex,
      start: window.validationStart,
      end: window.validationEnd
    });
    baselineValidationEvaluations.push(...validation.memberEvaluations);
    const conservative = stressEnabled
      ? evaluatePanel({
        parameters: selected.parameters,
        executionProfile: spec.executionProfiles.stress,
        role: 'panel-validation-stress-member',
        fold: window.fold,
        candidateIndex: selected.candidateIndex,
        start: window.validationStart,
        end: window.validationEnd
      })
      : null;
    if (conservative) stressValidationEvaluations.push(...conservative.memberEvaluations);
    folds.push({
      fold: window.fold,
      windows: {
        training: {
          firstTimestamp: aligned.timestamps[window.trainingStart],
          lastTimestamp: aligned.timestamps[window.trainingEnd - 1],
          barCount: window.trainingEnd - window.trainingStart
        },
        validation: {
          firstTimestamp: aligned.timestamps[window.validationStart],
          lastTimestamp: aligned.timestamps[window.validationEnd - 1],
          barCount: window.validationEnd - window.validationStart
        }
      },
      selectedParameters: selected.parameters,
      selectedCandidateIndex: selected.candidateIndex,
      training: {
        selectionRule: spec.deterministicTieBreaker,
        leaderboard: board
      },
      validation: {
        panel: validation.panel,
        categories: validation.categories,
        members: validation.members
      },
      conservative: conservative ? {
        panel: conservative.panel,
        categories: conservative.categories,
        members: conservative.members
      } : null
    });
  }
  const stability = parameterStability(folds);
  const outOfSample = aggregateMemberPanel(
    baselineValidationEvaluations,
    spec,
    categoryOrder,
    'out-of-sample-member'
  );
  const conservativeOutOfSample = stressEnabled
    ? aggregateMemberPanel(
      stressValidationEvaluations,
      spec,
      categoryOrder,
      'cost-stress-member'
    )
    : null;
  const lockedStart = aligned.timestamps.length - spec.validation.lockedTestBars;
  const candidateIndex = spec.candidates.findIndex(
    item => parametersKey(item) === parametersKey(stability.finalParameters)
  );
  const lockedBaseline = evaluatePanel({
    parameters: stability.finalParameters,
    executionProfile: spec.executionProfiles.selection,
    role: 'panel-locked-test-member',
    fold: null,
    candidateIndex,
    start: lockedStart,
    end: aligned.timestamps.length
  });
  const lockedConservative = stressEnabled
    ? evaluatePanel({
      parameters: stability.finalParameters,
      executionProfile: spec.executionProfiles.stress,
      role: 'panel-locked-test-stress-member',
      fold: null,
      candidateIndex,
      start: lockedStart,
      end: aligned.timestamps.length
    })
    : null;
  const lockedTest = {
    parameters: stability.finalParameters,
    selectionMethod: stability.method,
    data: {
      firstTimestamp: aligned.timestamps[lockedStart],
      lastTimestamp: aligned.timestamps.at(-1),
      barCount: spec.validation.lockedTestBars
    },
    panel: lockedBaseline.panel,
    categories: lockedBaseline.categories,
    members: lockedBaseline.members,
    conservative: lockedConservative ? {
      panel: lockedConservative.panel,
      categories: lockedConservative.categories,
      members: lockedConservative.members
    } : null
  };
  const warnings = [
    ...panelWarnings({
      spec,
      folds,
      stability,
      outOfSample,
      conservativeOutOfSample,
      lockedTest
    }),
    ...outOfSample.members.flatMap(item => item.warnings)
  ];
  const resultIdentity = {
    contract: 'PanelExperimentResult',
    version: 1,
    experimentSpecId: spec.id,
    experimentSpecHash: spec.hash,
    type: spec.type,
    hypothesis: spec.hypothesis,
    decisionRule: spec.decisionRule,
    objective: spec.objective,
    workload: spec.workload,
    selected: {
      parameters: stability.finalParameters,
      method: stability.method
    },
    folds,
    parameterStability: stability,
    outOfSample,
    lockedTest,
    costComparison: conservativeOutOfSample ? {
      selection: outOfSample.panel,
      conservative: conservativeOutOfSample.panel
    } : null,
    warnings: uniqueWarnings(warnings),
    evaluations,
    evidence: {
      strategy: spec.strategy,
      universe: {
        id: spec.universe.definitionId || spec.universe.id,
        definitionHash: spec.universe.definitionHash || null,
        snapshotId: spec.universe.snapshotId || null,
        hash: spec.universe.hash,
        provider: spec.universe.provider || null,
        memberSnapshots: spec.universe.members.map(member => ({
          symbol: member.symbol,
          snapshotId: member.snapshotId,
          hash: member.hash
        }))
      },
      commonSessions: spec.commonSessions,
      supportSeries: spec.supportSeries,
      cashProxy: spec.cashProxy
    }
  };
  return {
    ...resultIdentity,
    resultHash: hashObject(resultIdentity)
  };
}

module.exports = {
  PanelExperimentCancelledError,
  aggregateMemberPanel,
  benchmarkVerdict,
  compareCandidates,
  median,
  panelEvidence,
  parameterStability,
  parametersKey,
  runPanelExperiment
};
