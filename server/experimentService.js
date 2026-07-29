'use strict';

const crypto = require('crypto');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ServiceError } = require('./backtestService');
const { compileOrThrow } = require('./strategyRegistry');
const { createExperimentSpec, workloadPreview } = require('./experimentSpec');

const EXPERIMENT_RECORD_VERSION = 1;
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);
const EXPERIMENT_STATUS_COLUMNS = `
  id, record_version, spec_id, spec_hash, state, total_evaluations,
  completed_evaluations, progress_percentage, current_work_json,
  created_at, updated_at, started_at, completed_at, cancel_requested_at,
  recovery_count, reproduced_from_experiment_id,
  failure_code, failure_message, failure_details_json
`;

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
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
    parameters: parseJson(row.parameters_json, {}),
    executionProfile: parseJson(row.execution_profile_json, null),
    data: parseJson(row.data_json, null),
    metrics: parseJson(row.metrics_json, null),
    warnings: parseJson(row.warnings_json, []),
    createdAt: row.created_at
  };
}

function createExperimentService({
  queryAll,
  queryOne,
  runSQL,
  write,
  backtestService,
  now = () => new Date(),
  workerScript = path.join(__dirname, 'experimentWorkerThread.js'),
  autoStart = true,
  recoverOnStart = true
}) {
  let active = null;
  let scheduled = false;
  let stopped = false;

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

  function resolveContext(rawInput) {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) throw new ServiceError(400, 'INVALID_EXPERIMENT_INPUT', 'Experiment input must be a JSON object');
    const strategyId = String(rawInput.strategyId || rawInput.strategy?.id || '').trim();
    const strategyVersion = Number(rawInput.strategyVersion ?? rawInput.strategy?.version);
    if (!strategyId || !Number.isInteger(strategyVersion) || strategyVersion < 1) throw new ServiceError(400, 'INVALID_STRATEGY_REFERENCE', 'strategyId and positive integer strategyVersion are required');
    const strategy = backtestService.getStrategyVersion(strategyId, strategyVersion);
    const compilation = compileOrThrow(strategy.source, { language: strategy.language, languageVersion: strategy.languageVersion });
    if (compilation.sourceHash !== strategy.contentHash || compilation.astHash !== strategy.astHash) throw new ServiceError(500, 'STRATEGY_SNAPSHOT_INTEGRITY_FAILED', 'Saved strategy hashes do not match its source');
    const marketData = backtestService.resolveExplicitMarketDataSnapshot(rawInput).snapshot;
    return { strategy, compilation, marketData };
  }

  function prepare(rawInput, createdAt = now().toISOString()) {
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
    const createdAt = now().toISOString();
    write(() => runSQL(`
      INSERT OR REPLACE INTO experiment_evaluations (
        id, experiment_id, sequence, role, fold, candidate_index,
        parameters_json, execution_profile_json, data_json, metrics_json,
        warnings_json, result_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      `${experimentId}_${evaluation.id}`,
      experimentId,
      evaluation.sequence,
      evaluation.role,
      evaluation.fold,
      evaluation.candidateIndex,
      JSON.stringify(evaluation.parameters),
      JSON.stringify(evaluation.executionProfile),
      JSON.stringify(evaluation.data),
      JSON.stringify(evaluation.metrics),
      JSON.stringify(evaluation.warnings),
      JSON.stringify(evaluation),
      createdAt
    ]));
  }

  function finishCancelled(id) {
    const completedAt = now().toISOString();
    write(() => runSQL(`
      UPDATE experiments SET state = 'cancelled', completed_at = ?, updated_at = ?, current_work_json = NULL
      WHERE id = ? AND state IN ('queued', 'running', 'cancelling')
    `, [completedAt, completedAt, id]));
  }

  function finishFailed(id, failure) {
    const completedAt = now().toISOString();
    write(() => runSQL(`
      UPDATE experiments
      SET state = 'failed', failure_code = ?, failure_message = ?, failure_details_json = ?,
          completed_at = ?, updated_at = ?, current_work_json = NULL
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
    const report = {
      contract: 'ExperimentReport',
      version: 1,
      experimentId: id,
      generatedAt: now().toISOString(),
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
    report.markdown = experimentMarkdown(report);
    const completedAt = now().toISOString();
    write(() => runSQL(`
      UPDATE experiments
      SET state = 'completed', completed_evaluations = total_evaluations,
          progress_percentage = 100, current_work_json = NULL, result_json = ?,
          report_json = ?, completed_at = ?, updated_at = ?
      WHERE id = ? AND state = 'running'
    `, [JSON.stringify(resultWithoutEvaluations), JSON.stringify(report), completedAt, completedAt, id]));
  }

  function launch(row) {
    const specRecord = getSpec(row.spec_id);
    const snapshot = backtestService.getMarketDataSnapshot(specRecord.spec.marketData.snapshotId, { includeBars: true });
    if (snapshot.hash !== specRecord.spec.marketData.hash) {
      finishFailed(row.id, { code: 'EXPERIMENT_DATASET_HASH_MISMATCH', message: 'Experiment spec dataset hash does not match stored snapshot' });
      schedule();
      return;
    }
    const startedAt = now().toISOString();
    write(() => {
      runSQL('DELETE FROM experiment_evaluations WHERE experiment_id = ?', [row.id]);
      runSQL(`
        UPDATE experiments SET state = 'running', completed_evaluations = 0,
          progress_percentage = 0, current_work_json = NULL, started_at = ?, updated_at = ?,
          failure_code = NULL, failure_message = NULL, failure_details_json = NULL
        WHERE id = ? AND state = 'queued'
      `, [startedAt, startedAt, row.id]);
    });
    const current = queryOne('SELECT state FROM experiments WHERE id = ?', [row.id]);
    if (current?.state !== 'running') { schedule(); return; }
    const cancellationFlag = new SharedArrayBuffer(4);
    const worker = new Worker(workerScript, {
      workerData: {
        spec: specRecord.spec,
        compiled: parseJson(specRecord.row.strategy_ast_json, null),
        bars: snapshot.bars,
        cancellationFlag
      }
    });
    active = { id: row.id, worker, cancellationFlag: new Int32Array(cancellationFlag), terminalMessage: false };
    worker.on('message', message => {
      if (!active || active.id !== row.id) return;
      if (message.type === 'progress') {
        const updatedAt = now().toISOString();
        write(() => runSQL(`
          UPDATE experiments SET completed_evaluations = ?, progress_percentage = ?,
            current_work_json = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'cancelling')
        `, [message.progress.completedEvaluations, message.progress.percentage, JSON.stringify(message.progress.current), updatedAt, row.id]));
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
        if (!active.terminalMessage && !stopped) finishFailed(row.id, { code: 'EXPERIMENT_WORKER_EXIT', message: `Experiment worker exited with code ${code}` });
        active = null;
      }
      schedule();
    });
  }

  function pump() {
    if (stopped || active) return;
    const row = queryOne("SELECT * FROM experiments WHERE state = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1");
    if (row) launch(row);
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
    const request = {
      ...requestInput,
      strategyId: prepared.strategy.id,
      strategyVersion: prepared.strategy.version,
      marketDataSnapshotId: prepared.marketData.id
    };
    write(() => {
      runSQL(`
        INSERT OR IGNORE INTO experiment_specs (
          id, contract_version, spec_hash, spec_json, strategy_source_text,
          strategy_ast_json, market_data_snapshot_id, market_data_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [prepared.spec.id, prepared.spec.version, prepared.spec.hash, JSON.stringify(prepared.spec), prepared.strategy.source,
        prepared.compilation.canonicalJson, prepared.marketData.id, prepared.marketData.hash, createdAt]);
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
      write(() => runSQL(`UPDATE experiments SET state = 'cancelling', cancel_requested_at = ?, updated_at = ? WHERE id = ? AND state = 'running'`, [requestedAt, requestedAt, id]));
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
    const parentSnapshot = backtestService.getMarketDataSnapshot(spec.marketData.snapshotId, { includeBars: true });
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
    if (run.data.snapshot.hash !== evaluation.data.rangeHash) throw new ServiceError(500, 'EVALUATION_REPRODUCTION_DATA_HASH_MISMATCH', 'Reproduced evaluation range hash does not match the original evaluation');
    return run;
  }

  function compareExperiments(ids) {
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 10) throw new ServiceError(400, 'INVALID_EXPERIMENT_COMPARISON', 'Comparison requires 2-10 experiment IDs');
    const items = ids.map(id => getExperiment(id, { includeResult: true }));
    if (items.some(item => item.state !== 'completed')) throw new ServiceError(409, 'EXPERIMENT_COMPARISON_NOT_READY', 'Every compared experiment must be completed');
    const rows = items.map(item => {
      const metrics = item.result.outOfSample?.metrics || item.result.selected?.metrics || null;
      return {
        id: item.id,
        specHash: item.specHash,
        strategyHash: item.spec.strategy.contentHash,
        dataHash: item.spec.marketData.hash,
        type: item.spec.type,
        objective: item.spec.objective,
        metrics,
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
    const interrupted = queryAll("SELECT id FROM experiments WHERE state = 'running'");
    const cancelling = queryAll("SELECT id FROM experiments WHERE state = 'cancelling'");
    const recoveredAt = now().toISOString();
    write(() => {
      for (const row of interrupted) runSQL('DELETE FROM experiment_evaluations WHERE experiment_id = ?', [row.id]);
      runSQL(`
        UPDATE experiments SET state = 'queued', completed_evaluations = 0,
          progress_percentage = 0, current_work_json = NULL, started_at = NULL,
          recovery_count = recovery_count + 1, updated_at = ? WHERE state = 'running'
      `, [recoveredAt]);
      runSQL(`
        UPDATE experiments SET state = 'cancelled', completed_at = ?, updated_at = ?,
          current_work_json = NULL WHERE state = 'cancelling'
      `, [recoveredAt, recoveredAt]);
    });
  }

  async function stop() {
    stopped = true;
    if (active) {
      Atomics.store(active.cancellationFlag, 0, 1);
      await active.worker.terminate();
      active = null;
    }
  }

  if (recoverOnStart) recoverInterruptedWork();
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
  experimentMarkdown,
  serializeEvaluation,
  serializeEvaluationSummary,
  serializeExperiment
};
