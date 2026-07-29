'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const {
  benchmarkConclusion,
  sourceClassification
} = require('./labCliResearch');

const PORTFOLIO_ACTIONS = Object.freeze([
  'example',
  'run',
  'list',
  'show',
  'report',
  'reproduce'
]);

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
  return value;
}

const PORTFOLIO_EXAMPLE_SPEC = deepFreeze({
  contract: 'PortfolioBacktestRequest',
  version: 1,
  name: 'Two-asset rotation example',
  startingCash: 10000,
  riskFreeRate: 0,
  assets: [
    { symbol: 'AAPL', snapshotId: 'REPLACE_WITH_AAPL_SNAPSHOT_ID' },
    { symbol: 'NVDA', snapshotId: 'REPLACE_WITH_NVDA_SNAPSHOT_ID' }
  ],
  strategy: {
    type: 'scheduled-target-weights',
    initialWeights: {
      AAPL: 0.5,
      NVDA: 0.5
    },
    decisions: [
      {
        signalDate: '2025-06-20',
        reason: 'Example risk reduction',
        targetWeights: {
          AAPL: 0.25,
          NVDA: 0.25,
          CASH: 0.5
        }
      }
    ]
  },
  constraints: {
    maxPositions: 2,
    maxPositionWeight: 0.6,
    minCashWeight: 0,
    maxTurnoverPerRebalance: 1
  },
  executionProfile: 'baseline'
});

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function defaultReadFile(filePath) {
  return fs.readFileSync(path.resolve(filePath), 'utf8');
}

function parseJsonObject(raw, label) {
  let parsed;
  try {
    parsed = typeof raw === 'string' || Buffer.isBuffer(raw)
      ? JSON.parse(String(raw))
      : cloneJson(raw);
  } catch {
    throw new Error(`${label} must contain valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return parsed;
}

function parsePortfolioSpec(values = {}, { readFile = defaultReadFile } = {}) {
  const inlineSpec = values.spec;
  const specFile = values['spec-file'];
  const hasInlineSpec = inlineSpec !== undefined && inlineSpec !== null && inlineSpec !== '';
  const hasSpecFile = specFile !== undefined && specFile !== null && specFile !== '';

  if (hasInlineSpec && hasSpecFile) {
    throw new Error('Use either --spec or --spec-file, not both');
  }
  if (!hasInlineSpec && !hasSpecFile) {
    throw new Error('--spec or --spec-file is required');
  }

  if (hasInlineSpec) return parseJsonObject(inlineSpec, '--spec');
  return parseJsonObject(readFile(String(specFile)), '--spec-file');
}

function requireRunId(values) {
  const runId = String(values?.['run-id'] || '').trim();
  if (!runId) throw new Error('--run-id is required');
  return runId;
}

function requireServiceMethod(portfolioBacktestService, method) {
  if (!portfolioBacktestService || typeof portfolioBacktestService[method] !== 'function') {
    throw new Error(`portfolioBacktestService.${method} must be provided`);
  }
  return portfolioBacktestService[method].bind(portfolioBacktestService);
}

function portfolioAppHash(runId = '') {
  return runId
    ? `#/portfolio-strategies/${encodeURIComponent(runId)}`
    : '#/portfolio-strategies';
}

function result(data, { desiredExitCode = 0, runId = '' } = {}) {
  return {
    data,
    desiredExitCode,
    appHash: portfolioAppHash(runId)
  };
}

function portfolioSummary(run) {
  const assets = run?.marketData?.assets || run?.report?.marketData?.assets || [];
  const route = portfolioAppHash(run?.id || '');
  return {
    contract: 'TradingLabPortfolioBacktestSummary',
    version: 1,
    id: run?.id || null,
    state: run?.state || null,
    strategy: {
      type: run?.strategy?.type || run?.report?.strategy?.type || null,
      hash: run?.strategy?.hash || run?.report?.strategy?.hash || null
    },
    datasets: assets.map(asset => ({
      symbol: asset.symbol,
      datasetId: asset.datasetId || null,
      snapshotId: asset.snapshotId,
      snapshotHash: asset.hash,
      provenance: sourceClassification(null, asset.sources || [])
    })),
    parameters: {
      initialWeights: run?.report?.strategy?.initialWeights || null,
      constraints: run?.report?.strategy?.constraints || null
    },
    metrics: run?.metrics || run?.report?.metrics || null,
    conclusion: benchmarkConclusion(run?.metrics || run?.report?.metrics || null),
    warnings: (run?.report?.warnings || []).map(warning => ({
      code: warning.code || 'UNCLASSIFIED_WARNING',
      message: warning.message || String(warning)
    })),
    failure: run?.failure || null,
    caution: 'Historical portfolio backtests are not predictions or investment recommendations.',
    appHash: route
  };
}

function withoutPortfolioReport(run) {
  if (!run || typeof run !== 'object') return run;
  const { report: omittedReport, ...compact } = run;
  return compact;
}

function executePortfolioAction({
  action,
  values = {},
  portfolioBacktestService,
  readFile = defaultReadFile
} = {}) {
  if (!PORTFOLIO_ACTIONS.includes(action)) {
    throw new Error(`Portfolio action must be one of: ${PORTFOLIO_ACTIONS.join(', ')}`);
  }

  if (action === 'example') {
    return result({ example: cloneJson(PORTFOLIO_EXAMPLE_SPEC) });
  }

  if (action === 'run') {
    const run = requireServiceMethod(
      portfolioBacktestService,
      'runPortfolioBacktest'
    )(parsePortfolioSpec(values, { readFile }));
    const summary = portfolioSummary(run);
    return result(
      { run: withoutPortfolioReport(run), summary },
      {
        desiredExitCode: run?.state === 'completed' ? 0 : 2,
        runId: run?.id
      }
    );
  }

  if (action === 'list') {
    const runs = requireServiceMethod(
      portfolioBacktestService,
      'listRuns'
    )(values.limit == null || values.limit === '' ? 20 : values.limit);
    return result({ runs, summaries: runs.map(portfolioSummary) });
  }

  const runId = requireRunId(values);

  if (action === 'show') {
    const run = requireServiceMethod(portfolioBacktestService, 'getRun')(runId);
    return result(
      {
        run: withoutPortfolioReport(run),
        summary: portfolioSummary(run)
      },
      { runId: run.id || runId }
    );
  }

  if (action === 'report') {
    const run = requireServiceMethod(portfolioBacktestService, 'getRun')(runId);
    if (!run.report) {
      const error = new Error(`A report is not available while portfolio run state is ${run.state}`);
      error.apiCode = 'PORTFOLIO_BACKTEST_REPORT_NOT_READY';
      error.desiredExitCode = 2;
      throw error;
    }
    return {
      ...result(
        { report: run.report, summary: portfolioSummary(run) },
        { runId: run.id || runId }
      ),
      markdown: run.report.markdown
    };
  }

  const original = requireServiceMethod(
    portfolioBacktestService,
    'getRun'
  )(runId);
  const run = requireServiceMethod(
    portfolioBacktestService,
    'reproduceRun'
  )(runId);
  const summary = portfolioSummary(run);
  const originalSummary = portfolioSummary(original);
  const verification = run?.state === 'completed' ? {
    exactMetricsMatch: isDeepStrictEqual(summary.metrics, originalSummary.metrics),
    strategyHashMatch: summary.strategy.hash === originalSummary.strategy.hash,
    snapshotHashesMatch: isDeepStrictEqual(
      summary.datasets.map(item => item.snapshotHash),
      originalSummary.datasets.map(item => item.snapshotHash)
    ),
    parametersMatch: isDeepStrictEqual(summary.parameters, originalSummary.parameters)
  } : null;
  const exactMatch = verification
    ? Object.values(verification).every(Boolean)
    : false;
  return result(
    {
      run: withoutPortfolioReport(run),
      summary,
      reproductionOf: runId,
      verification
    },
    {
      desiredExitCode: run?.state === 'completed' && exactMatch ? 0 : 2,
      runId: run?.id
    }
  );
}

module.exports = {
  PORTFOLIO_ACTIONS,
  PORTFOLIO_EXAMPLE_SPEC,
  execute: executePortfolioAction,
  executePortfolioAction,
  parsePortfolioSpec,
  portfolioSummary,
  portfolioAppHash,
  withoutPortfolioReport
};
