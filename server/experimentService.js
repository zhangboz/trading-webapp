'use strict';

const crypto = require('crypto');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ServiceError } = require('./backtestService');
const { compileOrThrow } = require('./strategyRegistry');
const { createExperimentSpec, hashObject, workloadPreview } = require('./experimentSpec');
const { createPanelExperimentSpec, panelWorkloadPreview } = require('./panelExperimentSpec');
const { buildPanelExperimentReport } = require('./panelExperimentReport');

const EXPERIMENT_RECORD_VERSION = 1;
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);
const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const EXPERIMENT_STATUS_COLUMNS = `
  id, record_version, spec_id, spec_hash, state, total_evaluations,
  completed_evaluations, progress_percentage, current_work_json,
  created_at, updated_at, started_at, completed_at, cancel_requested_at,
  recovery_count, reproduced_from_experiment_id,
  failure_code, failure_message, failure_details_json, summary_json,
  lease_owner, lease_expires_at, heartbeat_at
`;

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function benchmarkVerdict(metrics) {
  if (!metrics || !Number.isFinite(metrics.excessReturn)) return 'unavailable';
  if (metrics.excessReturn > 0) return 'outperformed';
  if (metrics.excessReturn < 0) return 'underperformed';
  return 'matched';
}

function headlineMetrics(metrics) {
  if (!metrics) return null;
  return {
    totalReturn: metrics.totalReturn ?? null,
    buyAndHoldReturn: metrics.buyAndHoldReturn ?? null,
    excessReturn: metrics.excessReturn ?? null,
    maximumDrawdown: metrics.maximumDrawdown ?? null,
    sharpeRatio: metrics.sharpeRatio ?? null,
    completedRoundTrips: metrics.completedRoundTrips ?? null
  };
}

function experimentSummary(result) {
  if (!result) return null;
  if (result.contract === 'PanelExperimentResult') {
    const warningItems = Array.isArray(result.warnings) ? result.warnings : [];
    return {
      contract: 'TradingLabPanelExperimentSummary',
      version: 1,
      type: result.type,
      selectedParameters: result.selected?.parameters || null,
      panel: result.lockedTest?.panel || result.outOfSample?.panel || null,
      outOfSamplePanel: result.outOfSample?.panel || null,
      lockedTestPanel: result.lockedTest?.panel || null,
      lockedConservativePanel: result.lockedTest?.conservative?.panel || null,
      parameterStability: result.parameterStability ? {
        uniqueSelections: result.parameterStability.uniqueSelections,
        dominantShare: result.parameterStability.dominantShare,
        finalParameters: result.parameterStability.finalParameters
      } : null,
      costComparison: result.costComparison || null,
      warningCount: warningItems.length,
      warningCodes: [...new Set(warningItems.map(item => item.code).filter(Boolean))],
      warnings: warningItems.map(item => ({
        code: item.code,
        message: item.message,
        scope: item.scope || null
      }))
    };
  }
  const selectedMetrics = result.outOfSample?.metrics || result.selected?.metrics || null;
  const warningItems = Array.isArray(result.warnings) ? result.warnings : [];
  return {
    contract: 'TradingLabExperimentSummary',
    version: 1,
    type: result.type,
    selectedParameters: result.selected?.parameters || null,
    benchmarkVerdict: benchmarkVerdict(selectedMetrics),
    metrics: headlineMetrics(selectedMetrics),
    outOfSample: result.outOfSample ? {
      metrics: headlineMetrics(result.outOfSample.metrics),
      warningCodes: [...new Set((result.outOfSample.warnings || []).map(item => item.code).filter(Boolean))]
    } : null,
    lockedTest: result.lockedTest ? {
      parameters: result.lockedTest.parameters || null,
      rangeHash: result.lockedTest.data?.rangeHash || null,
      metrics: headlineMetrics(result.lockedTest.metrics),
      conservativeMetrics: headlineMetrics(result.lockedTest.conservativeMetrics),
      warningCodes: [...new Set((result.lockedTest.warnings || []).map(item => item.code).filter(Boolean))]
    } : null,
    parameterStability: result.parameterStability ? {
      uniqueSelections: result.parameterStability.uniqueSelections,
      dominantShare: result.parameterStability.dominantShare,
      finalParameters: result.parameterStability.finalParameters
    } : null,
    costComparison: result.costComparison ? {
      selection: headlineMetrics(result.costComparison.selection),
      conservative: headlineMetrics(result.costComparison.conservative)
    } : null,
    warningCount: warningItems.length,
    warningCodes: [...new Set(warningItems.map(item => item.code).filter(Boolean))]
  };
}

function compactEvaluation(evaluation) {
  const retainFullEvidence = new Set([
    'selected-stress',
    'validation-selected',
    'validation-stress',
    'locked-test',
    'locked-test-stress'
  ]).has(evaluation.role);
  if (retainFullEvidence) return evaluation;
  return {
    contract: evaluation.contract,
    version: evaluation.version,
    id: evaluation.id,
    sequence: evaluation.sequence,
    role: evaluation.role,
    fold: evaluation.fold,
    candidateIndex: evaluation.candidateIndex,
    ...(evaluation.symbol ? { symbol: evaluation.symbol } : {}),
    ...(evaluation.category ? { category: evaluation.category } : {}),
    parameters: evaluation.parameters,
    executionProfile: evaluation.executionProfile,
    data: evaluation.data,
    objectiveMetric: evaluation.objectiveMetric,
    objectiveValue: evaluation.objectiveValue,
    metrics: evaluation.metrics,
    warnings: evaluation.warnings,
    benchmark: evaluation.benchmark,
    ...(evaluation.benchmarkVerdict ? { benchmarkVerdict: evaluation.benchmarkVerdict } : {}),
    ...(evaluation.evidenceHash ? { evidenceHash: evaluation.evidenceHash } : {}),
    evidenceRetention: 'compact'
  };
}

function experimentMarkdown(report) {
  const result = report.result;
  const metrics = result.outOfSample?.metrics || result.selected?.metrics || null;
  const lines = [
    `# Experiment report: ${report.experimentId}`,
    '',
    `- Type: ${report.spec.type}`,
    `- Objective: ${report.spec.objective.metric} (${report.spec.objective.direction})`,
    `- Strategy: ${report.spec.strategy.id} v${report.spec.strategy.version}`,
    `- Source hash: \`${report.spec.strategy.contentHash}\``,
    `- AST hash: \`${report.spec.strategy.astHash}\``,
    `- Dataset snapshot: \`${report.spec.marketData.snapshotId}\``,
    `- Dataset hash: \`${report.spec.marketData.hash}\``,
    `- Candidates: ${report.spec.workload.candidateCount}`,
    `- Walk-forward folds: ${report.spec.workload.foldCount}`,
    `- Child evaluations: ${report.evaluationCount}`,
    `- Selection costs: ${report.spec.executionProfiles.selection.id}`,
    `- Stress costs: ${report.spec.executionProfiles.stress.id}`,
    `- Risk-free assumption: ${(report.spec.riskFreeRate * 100).toFixed(3)}% annual`,
    ''
  ];
  if (metrics) lines.push(
    '## Headline historical evidence',
    '',
    `- Return: ${metrics.totalReturn == null ? 'n/a' : `${(metrics.totalReturn * 100).toFixed(2)}%`}`,
    `- Excess return: ${metrics.excessReturn == null ? 'n/a' : `${(metrics.excessReturn * 100).toFixed(2)}%`}`,
    `- Maximum drawdown: ${metrics.maximumDrawdown == null ? 'n/a' : `${(metrics.maximumDrawdown * 100).toFixed(2)}%`}`,
    `- Sharpe ratio: ${metrics.sharpeRatio ?? 'n/a'}`,
    `- Completed round trips: ${metrics.completedRoundTrips ?? 'n/a'}`,
    ''
  );
  lines.push('## Robustness warnings', '');
  if (!result.warnings.length) lines.push('- No generated warning. This does not establish future performance.');
  for (const warning of result.warnings) lines.push(`- **${warning.code}** [${warning.scope?.kind || 'unspecified-scope'}]: ${warning.message} Evidence: \`${JSON.stringify(warning.evidence || {})}\``);
  lines.push(
    '',
    '## Interpretation boundary',
    '',
    'These are deterministic historical simulations. They are evidence about this strategy, dataset, validation protocol, and cost model—not investment advice or proof of future performance.',
    '',
    '## Immutable specification',
    '',
    '```json',
    JSON.stringify(report.spec, null, 2),
    '```'
  );
  return lines.join('\n');
}

function serializeExperiment(row, { includeResult = true, includeReport = false } = {}) {
  if (!row) return null;
  const progress = {
    completedEvaluations: Number(row.completed_evaluations),
    totalEvaluations: Number(row.total_evaluations),
    percentage: Number(row.progress_percentage),
    current: parseJson(row.current_work_json, null)
  };
  return {
    contract: 'Experiment',
    version: Number(row.record_version),
    id: row.id,
    state: row.state,
    specId: row.spec_id,
    specHash: row.spec_hash,
    progress,
    timestamps: {
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at || null,
      completedAt: row.completed_at || null,
      cancelRequestedAt: row.cancel_requested_at || null
    },
    recoveryCount: Number(row.recovery_count || 0),
    reproductionOf: row.reproduced_from_experiment_id || null,
    summary: parseJson(row.summary_json, null),
    lease: row.lease_owner ? {
      owner: row.lease_owner,
      expiresAt: row.lease_expires_at || null,
      heartbeatAt: row.heartbeat_at || null
    } : null,
    failure: row.failure_code ? {
      code: row.failure_code,
      message: row.failure_message,
      details: parseJson(row.failure_details_json, null)
    } : null,
    ...(includeResult ? { result: parseJson(row.result_json, null) } : {}),
    ...(includeReport ? { report: parseJson(row.report_json, null) } : {})
  };
}

function serializeEvaluation(row) {
  if (!row) return null;
  return parseJson(row.result_json, {
    id: row.id,
    sequence: Number(row.sequence),
    role: row.role,
    fold: row.fold == null ? null : Number(row.fold),
    candidateIndex: row.candidate_index == null ? null : Number(row.candidate_index),
    parameters: parseJson(row.parameters_json, {}),
    executionProfile: parseJson(row.execution_profile_json, null),
    data: parseJson(row.data_json, null),
    metrics: parseJson(row.metrics_json, null),
    warnings: parseJson(row.warnings_json, [])
  });
}

function serializeEvaluationSummary(row) {
  if (!row) return null;
  const prefix = `${row.experiment_id}_`;
  return {
    contract: 'ExperimentEvaluationSummary',
    version: 1,
    id: String(row.id).startsWith(prefix) ? String(row.id).slice(prefix.length) : String(row.id),
    sequence: Number(row.sequence),
    role: row.role,
    fold: row.fold == null ? null : Number(row.fold),
    candidateIndex: row.candidate_index == null ? null : Number(row.candidate_index),
    ...(row.symbol ? { symbol: row.symbol } : {}),
    ...(row.category ? { category: row.category } : {}),
    parameters: parseJson(row.parameters_json, {}),
    executionProfile: parseJson(row.execution_profile_json, null),
    data: parseJson(row.data_json, null),
    metrics: parseJson(row.metrics_json, null),
    warnings: parseJson(row.warnings_json, []),
    ...(row.benchmark_verdict ? { benchmarkVerdict: row.benchmark_verdict } : {}),
    ...(row.evidence_hash ? { evidenceHash: row.evidence_hash } : {}),
    createdAt: row.created_at
  };
}

function createExperimentService({
  queryAll,
  queryOne,
  runSQL,
  write,
  backtestService,
  universeService = null,
  now = () => new Date(),
  workerScript = path.join(__dirname, 'experimentWorkerThread.js'),
  autoStart = true,
  recoverOnStart = true,
  workerId = `worker_${process.pid}_${crypto.randomBytes(8).toString('hex')}`,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS
}) {
  if (!Number.isInteger(leaseDurationMs) || leaseDurationMs < 100) {
    throw new RangeError('Experiment leaseDurationMs must be an integer of at least 100 milliseconds');
  }
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 10 || heartbeatIntervalMs >= leaseDurationMs) {
    throw new RangeError('Experiment heartbeatIntervalMs must be at least 10 milliseconds and shorter than the lease');
  }
  let active = null;
  let scheduled = false;
  let stopped = false;
  let recoveryTimer = null;

  function leaseExpiry() {
    return new Date(now().getTime() + leaseDurationMs).toISOString();
  }

  function clearHeartbeat() {
    if (active?.heartbeatTimer) clearInterval(active.heartbeatTimer);
    if (active) active.heartbeatTimer = null;
  }

  function ownsLease(id) {
    const row = queryOne('SELECT state, lease_owner FROM experiments WHERE id = ?', [id]);
    return row?.lease_owner === workerId && ['running', 'cancelling'].includes(row.state);
  }

  function heartbeat(id) {
    if (!active || active.id !== id || stopped) return;
    const row = queryOne('SELECT state, lease_owner, cancel_requested_at FROM experiments WHERE id = ?', [id]);
    if (!row || row.lease_owner !== workerId || !['running', 'cancelling'].includes(row.state)) {
      Atomics.store(active.cancellationFlag, 0, 1);
      return;
    }
    if (row.state === 'cancelling' || row.cancel_requested_at) {
      Atomics.store(active.cancellationFlag, 0, 1);
    }
    const heartbeatAt = now().toISOString();
    write(() => runSQL(`
      UPDATE experiments
      SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND lease_owner = ? AND state IN ('running', 'cancelling')
    `, [heartbeatAt, leaseExpiry(), heartbeatAt, id, workerId]));
  }

  function getSpec(specId) {
    const row = queryOne('SELECT * FROM experiment_specs WHERE id = ?', [specId]);
    if (!row) throw new ServiceError(404, 'EXPERIMENT_SPEC_NOT_FOUND', `Experiment spec ${specId} was not found`);
    return { row, spec: parseJson(row.spec_json, null) };
  }

  function getExperiment(id, options = {}) {
    const row = queryOne('SELECT * FROM experiments WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'EXPERIMENT_NOT_FOUND', `Experiment ${id} was not found`);
    const experiment = serializeExperiment(row, options);
    experiment.spec = getSpec(row.spec_id).spec;
    return experiment;
  }

  function getExperimentStatus(id) {
    const row = queryOne(`SELECT ${EXPERIMENT_STATUS_COLUMNS} FROM experiments WHERE id = ?`, [id]);
    if (!row) throw new ServiceError(404, 'EXPERIMENT_NOT_FOUND', `Experiment ${id} was not found`);
    return serializeExperiment(row, { includeResult: false });
  }

  function listEvaluationSummaries(experimentId, { page = 1, limit = 25, role = null, fold = null } = {}) {
    getExperimentStatus(experimentId);
    const normalizedPage = Number(page);
    const normalizedLimit = Number(limit);
    if (!Number.isInteger(normalizedPage) || normalizedPage < 1) {
      throw new ServiceError(400, 'INVALID_EVALUATION_PAGE', 'Evaluation page must be a positive integer');
    }
    if (!Number.isInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > 100) {
      throw new ServiceError(400, 'INVALID_EVALUATION_PAGE_SIZE', 'Evaluation page size must be an integer from 1 to 100');
    }
    const normalizedRole = role == null || role === '' ? null : String(role);
    if (normalizedRole && !/^[a-z][a-z0-9-]{0,63}$/.test(normalizedRole)) {
      throw new ServiceError(400, 'INVALID_EVALUATION_ROLE', 'Evaluation role filter is invalid');
    }
    const normalizedFold = fold == null || fold === '' ? null : Number(fold);
    if (normalizedFold != null && (!Number.isInteger(normalizedFold) || normalizedFold < 1)) {
      throw new ServiceError(400, 'INVALID_EVALUATION_FOLD', 'Evaluation fold filter must be a positive integer');
    }
    const clauses = ['experiment_id = ?'];
    const params = [experimentId];
    if (normalizedRole) { clauses.push('role = ?'); params.push(normalizedRole); }
    if (normalizedFold != null) { clauses.push('fold = ?'); params.push(normalizedFold); }
    const where = clauses.join(' AND ');
    const total = Number(queryOne(`SELECT COUNT(*) AS count FROM experiment_evaluations WHERE ${where}`, params)?.count || 0);
    const offset = (normalizedPage - 1) * normalizedLimit;
    const rows = queryAll(`
      SELECT id, experiment_id, sequence, role, fold, candidate_index,
             symbol, category, evidence_hash, benchmark_verdict,
             parameters_json, execution_profile_json, data_json, metrics_json,
             warnings_json, created_at
      FROM experiment_evaluations
      WHERE ${where}
      ORDER BY sequence ASC
      LIMIT ? OFFSET ?
    `, [...params, normalizedLimit, offset]);
    return {
      contract: 'ExperimentEvaluationPage',
      version: 1,
      experimentId,
      page: normalizedPage,
      pageSize: normalizedLimit,
      total,
      totalPages: Math.ceil(total / normalizedLimit),
      hasPrevious: normalizedPage > 1,
      hasNext: offset + rows.length < total,
      filters: { role: normalizedRole, fold: normalizedFold },
      items: rows.map(serializeEvaluationSummary)
    };
  }

  function listExperiments({ limit = 20, state = null } = {}) {
    const normalizedLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const rows = state
      ? queryAll(`SELECT ${EXPERIMENT_STATUS_COLUMNS} FROM experiments WHERE state = ? ORDER BY created_at DESC, id DESC LIMIT ?`, [state, normalizedLimit])
      : queryAll(`SELECT ${EXPERIMENT_STATUS_COLUMNS} FROM experiments ORDER BY created_at DESC, id DESC LIMIT ?`, [normalizedLimit]);
    return rows.map(row => {
      const item = serializeExperiment(row, { includeResult: false });
      item.spec = getSpec(row.spec_id).spec;
      return item;
    });
  }

  function resolveStrategyContext(rawInput) {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) throw new ServiceError(400, 'INVALID_EXPERIMENT_INPUT', 'Experiment input must be a JSON object');
    const strategyId = String(rawInput.strategyId || rawInput.strategy?.id || '').trim();
    const strategyVersion = Number(rawInput.strategyVersion ?? rawInput.strategy?.version);
    if (!strategyId || !Number.isInteger(strategyVersion) || strategyVersion < 1) throw new ServiceError(400, 'INVALID_STRATEGY_REFERENCE', 'strategyId and positive integer strategyVersion are required');
    const strategy = backtestService.getStrategyVersion(strategyId, strategyVersion);
    const compilation = compileOrThrow(strategy.source, { language: strategy.language, languageVersion: strategy.languageVersion });
    if (compilation.sourceHash !== strategy.contentHash || compilation.astHash !== strategy.astHash) throw new ServiceError(500, 'STRATEGY_SNAPSHOT_INTEGRITY_FAILED', 'Saved strategy hashes do not match its source');
    return { strategy, compilation };
  }

  function resolveContext(rawInput) {
    const { strategy, compilation } = resolveStrategyContext(rawInput);
    const marketData = backtestService.resolveExplicitMarketDataSnapshot(rawInput).snapshot;
    return { strategy, compilation, marketData };
  }

  function prepare(rawInput, createdAt = now().toISOString()) {
    if (rawInput?.type === 'panel-walk-forward') {
      if (!universeService) {
        throw new ServiceError(503, 'UNIVERSE_SERVICE_UNAVAILABLE', 'Panel experiments require the research universe service');
      }
      const { strategy, compilation } = resolveStrategyContext(rawInput);
      const universeSnapshotId = String(
        rawInput.universeSnapshotId || rawInput.universe?.snapshotId || ''
      ).trim();
      if (!universeSnapshotId) {
        throw new ServiceError(400, 'UNIVERSE_SNAPSHOT_REQUIRED', 'Panel experiments require universeSnapshotId');
      }
      const universe = universeService.getSnapshot(universeSnapshotId);
      const verification = universeService.verifySnapshot(universeSnapshotId);
      if (!verification.matches) {
        throw new ServiceError(
          409,
          'UNIVERSE_SNAPSHOT_INTEGRITY_FAILED',
          'Panel experiment universe snapshot failed immutable verification',
          verification
        );
      }
      const series = universe.members.map(member => {
        const snapshot = backtestService.getMarketDataSnapshot(member.snapshotId, { includeBars: true });
        if (snapshot.hash !== member.snapshotHash) {
          throw new ServiceError(
            409,
            'PANEL_MEMBER_SNAPSHOT_HASH_MISMATCH',
            `${member.symbol} does not match its universe snapshot hash`
          );
        }
        return { symbol: member.symbol, bars: snapshot.bars };
      });
      const spec = createPanelExperimentSpec(rawInput, {
        compiled: compilation.compiled,
        strategy,
        universe,
        series,
        createdAt
      });
      return {
        strategy,
        compilation,
        universe,
        series,
        spec,
        preview: panelWorkloadPreview(spec, series)
      };
    }
    const context = resolveContext(rawInput);
    const spec = createExperimentSpec(rawInput, {
      compiled: context.compilation.compiled,
      strategy: context.strategy,
      marketData: context.marketData,
      createdAt
    });
    return { ...context, spec, preview: workloadPreview(spec, context.marketData.bars) };
  }

  function previewExperiment(rawInput) {
    const prepared = prepare(rawInput);
    return { spec: prepared.spec, workload: prepared.preview };
  }

  function schedule() {
    if (!autoStart || stopped || scheduled || active) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      pump();
    });
  }

  function persistEvaluation(experimentId, evaluation) {
    if (!ownsLease(experimentId)) return;
    const createdAt = now().toISOString();
    const persisted = compactEvaluation(evaluation);
    write(() => runSQL(`
      INSERT OR REPLACE INTO experiment_evaluations (
        id, experiment_id, sequence, role, fold, candidate_index,
        symbol, category, evidence_hash, benchmark_verdict,
        parameters_json, execution_profile_json, data_json, metrics_json,
        warnings_json, result_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      `${experimentId}_${evaluation.id}`,
      experimentId,
      evaluation.sequence,
      evaluation.role,
      evaluation.fold,
      evaluation.candidateIndex,
      evaluation.symbol || null,
      evaluation.category || null,
      evaluation.evidenceHash || null,
      evaluation.benchmarkVerdict || null,
      JSON.stringify(evaluation.parameters),
      JSON.stringify(evaluation.executionProfile),
      JSON.stringify(evaluation.data),
      JSON.stringify(evaluation.metrics),
      JSON.stringify(evaluation.warnings),
      JSON.stringify(persisted),
      createdAt
    ]));
  }

  function finishCancelled(id) {
    const completedAt = now().toISOString();
    write(() => runSQL(`
      UPDATE experiments SET state = 'cancelled', completed_at = ?, updated_at = ?, current_work_json = NULL,
        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
      WHERE id = ? AND state IN ('queued', 'running', 'cancelling')
    `, [completedAt, completedAt, id]));
  }

  function finishFailed(id, failure) {
    const completedAt = now().toISOString();
    write(() => runSQL(`
      UPDATE experiments
      SET state = 'failed', failure_code = ?, failure_message = ?, failure_details_json = ?,
          completed_at = ?, updated_at = ?, current_work_json = NULL
          , lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
      WHERE id = ? AND state IN ('queued', 'running', 'cancelling')
    `, [failure.code || 'EXPERIMENT_EXECUTION_FAILED', failure.message || 'Experiment execution failed', JSON.stringify(failure.details || null), completedAt, completedAt, id]));
  }

  function finishCompleted(id, result) {
    const row = queryOne('SELECT * FROM experiments WHERE id = ?', [id]);
    if (!row) return;
    if (row.state === 'cancelling') {
      finishCancelled(id);
      return;
    }
    const spec = getSpec(row.spec_id).spec;
    const resultWithoutEvaluations = { ...result, evaluationCount: result.evaluations.length };
    delete resultWithoutEvaluations.evaluations;
    const generatedAt = now().toISOString();
    const report = spec.type === 'panel-walk-forward'
      ? {
          ...buildPanelExperimentReport(spec, resultWithoutEvaluations),
          experimentId: id,
          generatedAt,
          spec,
          evaluationCount: result.evaluations.length,
          assumptions: [
            'Every member uses exact common daily sessions and its own buy-and-hold benchmark.',
            'One global parameter set is selected across category-balanced member evidence in each fold.',
            'Panel medians and breadth are cross-sectional evidence, not portfolio returns.',
            'Historical robustness evidence is not a prediction or investment recommendation.'
          ]
        }
      : {
          contract: 'ExperimentReport',
          version: 1,
          experimentId: id,
          generatedAt,
          spec,
          result: resultWithoutEvaluations,
          evaluationCount: result.evaluations.length,
          assumptions: [
            'All signals use completed bars and fill no earlier than the next bar open.',
            'Parameter selection uses training slices only; validation immediately follows training chronologically.',
            'Every child evaluation references the immutable parent dataset hash and an exact range hash.',
            'Historical robustness evidence is not a prediction or investment recommendation.'
          ]
        };
    if (spec.type !== 'panel-walk-forward') report.markdown = experimentMarkdown(report);
    const completedAt = now().toISOString();
    const summary = experimentSummary(resultWithoutEvaluations);
    write(() => runSQL(`
      UPDATE experiments
      SET state = 'completed', completed_evaluations = total_evaluations,
          progress_percentage = 100, current_work_json = NULL, result_json = ?,
          summary_json = ?, report_json = ?, completed_at = ?, updated_at = ?,
          lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
      WHERE id = ? AND state = 'running' AND lease_owner = ?
    `, [JSON.stringify(resultWithoutEvaluations), JSON.stringify(summary), JSON.stringify(report), completedAt, completedAt, id, workerId]));
  }

  function launch(row) {
    if (!ownsLease(row.id)) { schedule(); return; }
    const specRecord = getSpec(row.spec_id);
    let bars = null;
    let series = null;
    try {
      if (specRecord.spec.type === 'panel-walk-forward') {
        if (!universeService) {
          throw new ServiceError(503, 'UNIVERSE_SERVICE_UNAVAILABLE', 'Panel experiment worker cannot resolve its universe snapshot');
        }
        const universe = universeService.getSnapshot(specRecord.spec.universe.snapshotId);
        if (universe.hash !== specRecord.spec.universe.hash) {
          throw new ServiceError(409, 'UNIVERSE_SNAPSHOT_HASH_MISMATCH', 'Panel spec universe hash does not match stored snapshot');
        }
        series = specRecord.spec.universe.members.map(member => {
          const snapshot = backtestService.getMarketDataSnapshot(member.snapshotId, { includeBars: true });
          if (snapshot.hash !== member.hash) {
            throw new ServiceError(409, 'PANEL_MEMBER_SNAPSHOT_HASH_MISMATCH', `${member.symbol} snapshot hash changed`);
          }
          return { symbol: member.symbol, bars: snapshot.bars };
        });
      } else {
        const snapshot = backtestService.getMarketDataSnapshot(specRecord.spec.marketData.snapshotId, { includeBars: true });
        if (snapshot.hash !== specRecord.spec.marketData.hash) {
          throw new ServiceError(409, 'EXPERIMENT_DATASET_HASH_MISMATCH', 'Experiment spec dataset hash does not match stored snapshot');
        }
        bars = snapshot.bars;
      }
    } catch (error) {
      finishFailed(row.id, {
        code: error.apiCode || error.code || 'EXPERIMENT_EVIDENCE_RESOLUTION_FAILED',
        message: error.message,
        details: error.details || null
      });
      schedule();
      return;
    }
    const cancellationFlag = new SharedArrayBuffer(4);
    const worker = new Worker(workerScript, {
      workerData: {
        spec: specRecord.spec,
        compiled: parseJson(specRecord.row.strategy_ast_json, null),
        ...(series ? { series } : { bars }),
        cancellationFlag
      }
    });
    active = {
      id: row.id,
      worker,
      cancellationFlag: new Int32Array(cancellationFlag),
      terminalMessage: false,
      heartbeatTimer: null
    };
    active.heartbeatTimer = setInterval(() => heartbeat(row.id), heartbeatIntervalMs);
    active.heartbeatTimer.unref?.();
    worker.on('message', message => {
      if (!active || active.id !== row.id) return;
      if (message.type === 'progress') {
        const updatedAt = now().toISOString();
        if (!ownsLease(row.id)) return;
        write(() => runSQL(`
          UPDATE experiments SET completed_evaluations = ?, progress_percentage = ?,
            current_work_json = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'cancelling')
              AND lease_owner = ?
        `, [message.progress.completedEvaluations, message.progress.percentage, JSON.stringify(message.progress.current), updatedAt, row.id, workerId]));
      } else if (message.type === 'evaluation') {
        persistEvaluation(row.id, message.evaluation);
      } else if (message.type === 'result') {
        active.terminalMessage = true;
        finishCompleted(row.id, message.result);
      } else if (message.type === 'error') {
        active.terminalMessage = true;
        if (message.error.code === 'EXPERIMENT_CANCELLED') finishCancelled(row.id);
        else finishFailed(row.id, message.error);
      }
    });
    worker.on('error', error => {
      if (!active || active.id !== row.id || active.terminalMessage || stopped) return;
      active.terminalMessage = true;
      finishFailed(row.id, { code: 'EXPERIMENT_WORKER_ERROR', message: error.message });
    });
    worker.on('exit', code => {
      if (active?.id === row.id) {
        clearHeartbeat();
        if (!active.terminalMessage && !stopped) finishFailed(row.id, { code: 'EXPERIMENT_WORKER_EXIT', message: `Experiment worker exited with code ${code}` });
        active = null;
      }
      schedule();
    });
  }

  function pump() {
    if (stopped || active) return;
    if (recoverOnStart) recoverInterruptedWork();
    const row = queryOne("SELECT * FROM experiments WHERE state = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1");
    if (!row) return;
    const startedAt = now().toISOString();
    let claimed = false;
    write(() => {
      runSQL(`
        UPDATE experiments SET state = 'running', completed_evaluations = 0,
          progress_percentage = 0, current_work_json = NULL,
          started_at = COALESCE(started_at, ?), updated_at = ?,
          failure_code = NULL, failure_message = NULL, failure_details_json = NULL,
          lease_owner = ?, lease_expires_at = ?, heartbeat_at = ?
        WHERE id = ? AND state = 'queued'
          AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
      `, [startedAt, startedAt, workerId, leaseExpiry(), startedAt, row.id, startedAt]);
      claimed = queryOne(
        "SELECT 1 AS claimed FROM experiments WHERE id = ? AND state = 'running' AND lease_owner = ?",
        [row.id, workerId]
      ) != null;
      if (claimed) runSQL('DELETE FROM experiment_evaluations WHERE experiment_id = ?', [row.id]);
    });
    if (claimed) launch(queryOne('SELECT * FROM experiments WHERE id = ?', [row.id]));
    else schedule();
  }

  function createExperiment(rawInput, { reproducedFrom = null } = {}) {
    const createdAt = now().toISOString();
    const prepared = prepare(rawInput, createdAt);
    const expectedSpecHash = rawInput?.expectedSpecHash;
    if (expectedSpecHash != null && !/^[a-f0-9]{64}$/.test(String(expectedSpecHash))) {
      throw new ServiceError(400, 'INVALID_EXPERIMENT_PREVIEW_HASH', 'expectedSpecHash must be a lowercase SHA-256 hash');
    }
    if (expectedSpecHash && prepared.spec.hash !== expectedSpecHash) {
      throw new ServiceError(
        409,
        'EXPERIMENT_PREVIEW_MISMATCH',
        'Experiment inputs changed after preview. Preview the workload again before launching.',
        { expectedSpecHash, actualSpecHash: prepared.spec.hash }
      );
    }
    const id = `exp_${createdAt.replace(/[-:.TZ]/g, '').slice(0, 17)}_${crypto.randomBytes(4).toString('hex')}`;
    const { expectedSpecHash: omittedExpectedSpecHash, ...requestInput } = rawInput;
    const isPanel = prepared.spec.type === 'panel-walk-forward';
    const request = {
      ...requestInput,
      strategyId: prepared.strategy.id,
      strategyVersion: prepared.strategy.version,
      ...(isPanel
        ? { universeSnapshotId: prepared.universe.id }
        : { marketDataSnapshotId: prepared.marketData.id })
    };
    const dataIdentity = isPanel
      ? { id: prepared.universe.id, hash: prepared.universe.hash }
      : { id: prepared.marketData.id, hash: prepared.marketData.hash };
    write(() => {
      runSQL(`
        INSERT OR IGNORE INTO experiment_specs (
          id, contract_version, spec_hash, spec_json, strategy_source_text,
          strategy_ast_json, market_data_snapshot_id, market_data_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [prepared.spec.id, prepared.spec.version, prepared.spec.hash, JSON.stringify(prepared.spec), prepared.strategy.source,
        prepared.compilation.canonicalJson, dataIdentity.id, dataIdentity.hash, createdAt]);
      runSQL(`
        INSERT INTO experiments (
          id, record_version, spec_id, spec_hash, state, total_evaluations,
          request_json, created_at, updated_at, reproduced_from_experiment_id
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      `, [id, EXPERIMENT_RECORD_VERSION, prepared.spec.id, prepared.spec.hash, prepared.spec.workload.totalEvaluations,
        JSON.stringify(request), createdAt, createdAt, reproducedFrom]);
    });
    schedule();
    return getExperiment(id, { includeResult: false });
  }

  function cancelExperiment(id) {
    const row = queryOne('SELECT * FROM experiments WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'EXPERIMENT_NOT_FOUND', `Experiment ${id} was not found`);
    if (TERMINAL_STATES.has(row.state)) return getExperiment(id, { includeResult: true });
    const requestedAt = now().toISOString();
    if (row.state === 'queued') finishCancelled(id);
    else {
      write(() => runSQL(`UPDATE experiments SET state = 'cancelling', cancel_requested_at = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'cancelling')`, [requestedAt, requestedAt, id]));
      if (active?.id === id) Atomics.store(active.cancellationFlag, 0, 1);
    }
    return getExperiment(id, { includeResult: true });
  }

  function getEvaluation(experimentId, evaluationId) {
    const row = queryOne('SELECT * FROM experiment_evaluations WHERE experiment_id = ? AND id = ?', [experimentId, `${experimentId}_${evaluationId}`]);
    if (!row) throw new ServiceError(404, 'EXPERIMENT_EVALUATION_NOT_FOUND', `Evaluation ${evaluationId} was not found in experiment ${experimentId}`);
    return serializeEvaluation(row);
  }

  function getExperimentReport(id) {
    const row = queryOne('SELECT * FROM experiments WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'EXPERIMENT_NOT_FOUND', `Experiment ${id} was not found`);
    const report = parseJson(row.report_json, null);
    if (!report) throw new ServiceError(409, 'EXPERIMENT_REPORT_NOT_READY', `Experiment ${id} does not have a completed report`);
    return report;
  }

  function reproduceExperiment(id) {
    const row = queryOne('SELECT * FROM experiments WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'EXPERIMENT_NOT_FOUND', `Experiment ${id} was not found`);
    return createExperiment(parseJson(row.request_json, {}), { reproducedFrom: id });
  }

  function reproduceEvaluation(experimentId, evaluationId) {
    const evaluation = getEvaluation(experimentId, evaluationId);
    const experimentRow = queryOne('SELECT * FROM experiments WHERE id = ?', [experimentId]);
    if (!experimentRow) throw new ServiceError(404, 'EXPERIMENT_NOT_FOUND', `Experiment ${experimentId} was not found`);
    const specRecord = getSpec(experimentRow.spec_id);
    const spec = specRecord.spec;
    const panel = spec.type === 'panel-walk-forward';
    const snapshotId = panel ? evaluation.data.snapshotId : spec.marketData.snapshotId;
    const expectedParentHash = panel ? evaluation.data.parentSnapshotHash : spec.marketData.hash;
    const parentSnapshot = backtestService.getMarketDataSnapshot(snapshotId, { includeBars: true });
    if (parentSnapshot.hash !== expectedParentHash) {
      throw new ServiceError(409, 'EVALUATION_PARENT_SNAPSHOT_HASH_MISMATCH', 'Evaluation parent snapshot no longer matches immutable evidence');
    }
    const bars = parentSnapshot.bars.filter(bar => bar.timestamp >= evaluation.data.firstTimestamp && bar.timestamp <= evaluation.data.lastTimestamp);
    const savedStrategy = backtestService.getStrategyVersion(spec.strategy.id, spec.strategy.version);
    const run = backtestService.runFromExactBars({
      strategySnapshot: {
        id: spec.strategy.id,
        version: spec.strategy.version,
        name: savedStrategy.name,
        description: savedStrategy.description,
        source: specRecord.row.strategy_source_text,
        language: spec.strategy.language,
        languageVersion: spec.strategy.languageVersion,
        contentHash: spec.strategy.contentHash,
        astHash: spec.strategy.astHash
      },
      parameters: evaluation.parameters,
      bars,
      startingCash: spec.startingCash,
      executionProfile: evaluation.executionProfile,
      riskFreeRate: spec.riskFreeRate,
      reproducedFrom: `${experimentId}/${evaluationId}`
    });
    const reproducedRangeHash = panel
      ? hashObject(bars.map(bar => ({
        timestamp: bar.timestamp,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume ?? null
      })))
      : run.data.snapshot.hash;
    if (reproducedRangeHash !== evaluation.data.rangeHash) throw new ServiceError(500, 'EVALUATION_REPRODUCTION_DATA_HASH_MISMATCH', 'Reproduced evaluation range hash does not match the original evaluation');
    return run;
  }

  function compareExperiments(ids) {
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 10) throw new ServiceError(400, 'INVALID_EXPERIMENT_COMPARISON', 'Comparison requires 2-10 experiment IDs');
    const items = ids.map(id => getExperiment(id, { includeResult: true }));
    if (items.some(item => item.state !== 'completed')) throw new ServiceError(409, 'EXPERIMENT_COMPARISON_NOT_READY', 'Every compared experiment must be completed');
    const rows = items.map(item => {
      const metrics = item.result.outOfSample?.metrics || item.result.selected?.metrics || null;
      const panel = item.result.lockedTest?.panel || item.result.outOfSample?.panel || null;
      return {
        id: item.id,
        specHash: item.specHash,
        strategyHash: item.spec.strategy.contentHash,
        dataHash: item.spec.marketData?.hash || item.spec.universe?.hash || null,
        type: item.spec.type,
        objective: item.spec.objective,
        metrics,
        panel,
        evidenceBoundary: panel
          ? 'Cross-sectional panel medians and breadth are not portfolio returns.'
          : null,
        warningCodes: item.result.warnings.map(warning => warning.code)
      };
    });
    const baseline = rows[0];
    return {
      contract: 'ExperimentComparison',
      version: 1,
      baselineExperimentId: baseline.id,
      experiments: rows.map(item => ({
        ...item,
        differencesFromBaseline: item.metrics && baseline.metrics ? {
          totalReturn: item.metrics.totalReturn - baseline.metrics.totalReturn,
          excessReturn: item.metrics.excessReturn - baseline.metrics.excessReturn,
          maximumDrawdown: item.metrics.maximumDrawdown - baseline.metrics.maximumDrawdown
        } : item.panel && baseline.panel ? {
          categoryBalancedMedianExcessReturn:
            item.panel.categoryBalancedMedianExcessReturn
              - baseline.panel.categoryBalancedMedianExcessReturn,
          benchmarkWinShare: item.panel.benchmarkWinShare - baseline.panel.benchmarkWinShare,
          medianMaximumDrawdown:
            item.panel.medianMaximumDrawdown - baseline.panel.medianMaximumDrawdown
        } : null
      }))
    };
  }

  async function waitForExperiment(id, { timeoutMs = 120_000, intervalMs = 25 } = {}) {
    const started = Date.now();
    while (Date.now() - started <= timeoutMs) {
      const experiment = getExperiment(id, { includeResult: true });
      if (TERMINAL_STATES.has(experiment.state)) return experiment;
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    throw new ServiceError(408, 'EXPERIMENT_WAIT_TIMEOUT', `Experiment ${id} did not finish within ${timeoutMs} ms`);
  }

  function recoverInterruptedWork() {
    const recoveredAt = now().toISOString();
    const interrupted = queryAll(`
      SELECT id FROM experiments
      WHERE state = 'running'
        AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
    `, [recoveredAt]);
    const cancelling = queryAll(`
      SELECT id FROM experiments
      WHERE state = 'cancelling'
        AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
    `, [recoveredAt]);
    if (!interrupted.length && !cancelling.length) return;
    write(() => {
      for (const row of interrupted) runSQL('DELETE FROM experiment_evaluations WHERE experiment_id = ?', [row.id]);
      for (const row of interrupted) runSQL(`
        UPDATE experiments SET state = 'queued', completed_evaluations = 0,
          progress_percentage = 0, current_work_json = NULL, started_at = NULL,
          recovery_count = recovery_count + 1, updated_at = ?,
          lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
        WHERE id = ? AND state = 'running'
          AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
      `, [recoveredAt, row.id, recoveredAt]);
      for (const row of cancelling) runSQL(`
        UPDATE experiments SET state = 'cancelled', completed_at = ?, updated_at = ?,
          current_work_json = NULL, lease_owner = NULL, lease_expires_at = NULL,
          heartbeat_at = NULL WHERE id = ? AND state = 'cancelling'
          AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
      `, [recoveredAt, recoveredAt, row.id, recoveredAt]);
    });
  }

  async function stop() {
    stopped = true;
    if (recoveryTimer) {
      clearInterval(recoveryTimer);
      recoveryTimer = null;
    }
    if (active) {
      const activeId = active.id;
      clearHeartbeat();
      Atomics.store(active.cancellationFlag, 0, 1);
      await active.worker.terminate();
      active = null;
      const stoppedAt = now().toISOString();
      write(() => {
        const row = queryOne('SELECT state, lease_owner FROM experiments WHERE id = ?', [activeId]);
        if (row?.lease_owner !== workerId) return;
        if (row.state === 'cancelling') {
          runSQL(`
            UPDATE experiments SET state = 'cancelled', completed_at = ?, updated_at = ?,
              current_work_json = NULL, lease_owner = NULL, lease_expires_at = NULL,
              heartbeat_at = NULL WHERE id = ? AND lease_owner = ?
          `, [stoppedAt, stoppedAt, activeId, workerId]);
        } else if (row.state === 'running') {
          runSQL('DELETE FROM experiment_evaluations WHERE experiment_id = ?', [activeId]);
          runSQL(`
            UPDATE experiments SET state = 'queued', completed_evaluations = 0,
              progress_percentage = 0, current_work_json = NULL, started_at = NULL,
              recovery_count = recovery_count + 1, updated_at = ?,
              lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
            WHERE id = ? AND lease_owner = ?
          `, [stoppedAt, activeId, workerId]);
        }
      });
    }
  }

  if (recoverOnStart) recoverInterruptedWork();
  if (autoStart && recoverOnStart) {
    recoveryTimer = setInterval(() => {
      if (!stopped) schedule();
    }, heartbeatIntervalMs);
    recoveryTimer.unref?.();
  }
  schedule();

  return {
    cancelExperiment,
    compareExperiments,
    createExperiment,
    getEvaluation,
    getExperiment,
    getExperimentStatus,
    getExperimentReport,
    listEvaluationSummaries,
    listExperiments,
    previewExperiment,
    reproduceExperiment,
    reproduceEvaluation,
    stop,
    waitForExperiment
  };
}

module.exports = {
  EXPERIMENT_RECORD_VERSION,
  TERMINAL_STATES,
  createExperimentService,
  experimentSummary,
  experimentMarkdown,
  serializeEvaluation,
  serializeEvaluationSummary,
  serializeExperiment
};
