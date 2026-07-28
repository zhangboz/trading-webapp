'use strict';

const crypto = require('crypto');
const { normalizeExecutionProfile } = require('./executionProfiles');
const {
  PORTFOLIO_ENGINE_ID,
  PORTFOLIO_ENGINE_VERSION,
  PortfolioBacktestEngine,
  normalizeScheduledStrategy
} = require('./portfolioBacktestEngine');
const { ServiceError } = require('./backtestService');

const PORTFOLIO_RUN_RECORD_VERSION = 1;
const SYMBOL_PATTERN = /^(?=.{1,12}$)[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?$/;

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function hashObject(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function numberValue(value, fallback) {
  if (value == null || value === '') return fallback;
  const number = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isFinite(number) ? number : NaN;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function serializePortfolioRun(row, { includeReport = true } = {}) {
  if (!row) return null;
  const manifest = parseJson(row.snapshot_manifest_json, []);
  const run = {
    id: row.id,
    recordVersion: Number(row.record_version),
    state: row.state,
    name: row.name,
    strategy: {
      type: row.strategy_type,
      hash: row.strategy_hash
    },
    engine: {
      id: row.engine_id,
      version: Number(row.engine_version)
    },
    timeframe: row.timeframe,
    startingCash: Number(row.starting_cash),
    riskFreeRate: Number(row.risk_free_rate),
    universe: manifest.map(asset => asset.symbol),
    marketData: {
      assets: manifest,
      manifestHash: row.snapshot_manifest_hash,
      exactlyReproducible: true
    },
    executionSettings: parseJson(row.execution_settings_json, null),
    metrics: parseJson(row.metrics_json, null),
    failure: row.failure_code ? {
      code: row.failure_code,
      message: row.failure_details
    } : null,
    reproducedFrom: row.reproduced_from_run_id || null,
    timestamps: {
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at || null,
      completedAt: row.completed_at || null
    }
  };
  if (includeReport) run.report = parseJson(row.report_json, null);
  return run;
}

function reportMarkdown(report) {
  const percent = value => value == null ? 'n/a' : `${(Number(value) * 100).toFixed(2)}%`;
  const lines = [
    `# Portfolio backtest ${report.runId}`,
    '',
    `- Strategy adapter: \`${report.strategy.type}\``,
    `- Universe: ${report.marketData.assets.map(asset => asset.symbol).join(', ')}`,
    `- Common bars: ${report.marketData.alignment.commonBarCount}`,
    `- Starting cash: $${Number(report.startingCash).toFixed(2)}`,
    `- Total return: ${percent(report.metrics.totalReturn)}`,
    `- Equal-weight benchmark: ${percent(report.metrics.buyAndHoldReturn)}`,
    `- Maximum drawdown: ${percent(report.metrics.maximumDrawdown)}`,
    `- Ending equity: $${Number(report.metrics.endingEquity).toFixed(2)}`,
    '',
    '## Allocation decisions',
    '',
    '| Signal | Reason | Target weights |',
    '| --- | --- | --- |',
    ...report.decisions.map(decision => [
      decision.signalDate,
      String(decision.reason).replace(/\|/g, '\\|'),
      Object.entries(decision.targetWeights)
        .filter(([, weight]) => weight > 0)
        .map(([symbol, weight]) => `${symbol} ${(weight * 100).toFixed(1)}%`)
        .join(', ')
    ].join(' | ')),
    '',
    '## Fill ledger',
    '',
    '| Executed | Symbol | Side | Quantity | Price | Fees |',
    '| --- | --- | --- | ---: | ---: | ---: |',
    ...report.fills.map(fill => [
      fill.executedAt,
      fill.symbol,
      fill.side,
      fill.quantity,
      `$${fill.price.toFixed(4)}`,
      `$${fill.fees.total.toFixed(2)}`
    ].join(' | ')),
    '',
    '## Assumptions',
    '',
    ...report.assumptions.map(item => `- ${item}`)
  ];
  return lines.join('\n');
}

function createPortfolioBacktestService({
  queryAll,
  queryOne,
  runSQL,
  write,
  backtestService,
  now = () => new Date()
}) {
  const engine = new PortfolioBacktestEngine();

  function getRun(id, options) {
    const row = queryOne('SELECT * FROM portfolio_backtest_runs WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'PORTFOLIO_BACKTEST_NOT_FOUND', `Portfolio backtest ${id} was not found`);
    return serializePortfolioRun(row, options);
  }

  function listRuns(limit = 20) {
    const normalizedLimit = Number(limit);
    if (!Number.isInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > 100) {
      throw new ServiceError(400, 'INVALID_LIMIT', 'Limit must be an integer from 1 to 100');
    }
    return queryAll(
      'SELECT * FROM portfolio_backtest_runs ORDER BY created_at DESC, id DESC LIMIT ?',
      [normalizedLimit]
    ).map(row => serializePortfolioRun(row, { includeReport: false }));
  }

  function resolveSnapshots(rawInput, startingCash, riskFreeRate) {
    const rawAssets = rawInput.assets ?? rawInput.marketData?.assets;
    const snapshots = [];
    if (Array.isArray(rawAssets) && rawAssets.length) {
      for (let index = 0; index < rawAssets.length; index += 1) {
        const asset = rawAssets[index];
        if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
          throw new ServiceError(400, 'INVALID_PORTFOLIO_ASSETS', `assets[${index}] must be an object`);
        }
        const snapshotId = String(asset.marketDataSnapshotId || asset.snapshotId || '').trim();
        if (!snapshotId) {
          throw new ServiceError(400, 'INVALID_PORTFOLIO_ASSETS', `assets[${index}].snapshotId is required`);
        }
        const snapshot = backtestService.getMarketDataSnapshot(snapshotId, { includeBars: true });
        const requestedSymbol = String(asset.symbol || '').trim().toUpperCase();
        if (requestedSymbol && requestedSymbol !== snapshot.symbol) {
          throw new ServiceError(
            400,
            'PORTFOLIO_SNAPSHOT_SYMBOL_MISMATCH',
            `assets[${index}] declares ${requestedSymbol}, but snapshot ${snapshotId} contains ${snapshot.symbol}`
          );
        }
        snapshots.push(snapshot);
      }
    } else {
      const rawSymbols = Array.isArray(rawInput.symbols)
        ? rawInput.symbols
        : String(rawInput.symbols || rawInput.universe || '').split(',');
      const symbols = [...new Set(rawSymbols.map(value => String(value).trim().toUpperCase()).filter(Boolean))];
      const startDate = String(rawInput.startDate || '').trim();
      const endDate = String(rawInput.endDate || '').trim();
      const timeframe = String(rawInput.timeframe || '1d').trim().toLowerCase();
      if (!symbols.length) {
        throw new ServiceError(
          400,
          'PORTFOLIO_ASSETS_REQUIRED',
          'Provide immutable assets with snapshotId values, or symbols with a date range.'
        );
      }
      if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) {
        throw new ServiceError(
          400,
          'INVALID_PORTFOLIO_DATE_RANGE',
          'Symbol-based portfolio runs require valid startDate and endDate values in YYYY-MM-DD order.'
        );
      }
      if (!['1d', '1m'].includes(timeframe)) {
        throw new ServiceError(400, 'INVALID_PORTFOLIO_TIMEFRAME', 'timeframe must be 1d or 1m');
      }
      for (const symbol of symbols) {
        if (!SYMBOL_PATTERN.test(symbol)) {
          throw new ServiceError(400, 'INVALID_PORTFOLIO_SYMBOL', `${symbol} is not a valid ticker`);
        }
        snapshots.push(backtestService.resolveMarketDataSnapshot({
          symbol,
          startDate,
          endDate,
          timeframe,
          startingCash,
          riskFreeRate
        }));
      }
    }

    if (snapshots.length > 50) {
      throw new ServiceError(400, 'PORTFOLIO_ASSET_LIMIT', 'A portfolio backtest supports at most 50 assets');
    }
    const symbols = new Set();
    const snapshotIds = new Set();
    let timeframe = null;
    for (const snapshot of snapshots) {
      if (symbols.has(snapshot.symbol)) {
        throw new ServiceError(400, 'DUPLICATE_PORTFOLIO_SYMBOL', `The universe contains ${snapshot.symbol} more than once`);
      }
      if (snapshotIds.has(snapshot.id)) {
        throw new ServiceError(400, 'DUPLICATE_PORTFOLIO_SNAPSHOT', `Snapshot ${snapshot.id} is selected more than once`);
      }
      if (snapshot.barCount < 2) {
        throw new ServiceError(422, 'INSUFFICIENT_PORTFOLIO_MARKET_DATA', `${snapshot.symbol} snapshot requires at least two bars`);
      }
      if (timeframe == null) timeframe = snapshot.timeframe;
      if (snapshot.timeframe !== timeframe) {
        throw new ServiceError(400, 'PORTFOLIO_TIMEFRAME_MISMATCH', 'Every selected snapshot must use the same timeframe');
      }
      symbols.add(snapshot.symbol);
      snapshotIds.add(snapshot.id);
    }
    return snapshots.sort((left, right) => left.symbol.localeCompare(right.symbol));
  }

  function runPortfolioBacktest(rawInput, { reproducedFrom = null } = {}) {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new ServiceError(400, 'INVALID_PORTFOLIO_BACKTEST_INPUT', 'Portfolio backtest input must be a JSON object');
    }
    const startingCash = numberValue(rawInput.startingCash, 10000);
    if (!Number.isFinite(startingCash) || startingCash < 100 || startingCash > 1_000_000_000) {
      throw new ServiceError(400, 'INVALID_PORTFOLIO_STARTING_CASH', 'startingCash must be between 100 and 1000000000');
    }
    const riskFreeRate = numberValue(rawInput.riskFreeRate, 0);
    if (!Number.isFinite(riskFreeRate) || riskFreeRate < -0.2 || riskFreeRate > 1) {
      throw new ServiceError(400, 'INVALID_PORTFOLIO_RISK_FREE_RATE', 'riskFreeRate must be between -0.2 and 1');
    }
    const name = String(rawInput.name || 'Scheduled portfolio allocation test').trim();
    if (name.length < 2 || name.length > 120) {
      throw new ServiceError(400, 'INVALID_PORTFOLIO_BACKTEST_NAME', 'name must contain 2-120 characters');
    }
    const snapshots = resolveSnapshots(rawInput, startingCash, riskFreeRate);
    const symbols = snapshots.map(snapshot => snapshot.symbol);
    const strategy = normalizeScheduledStrategy(
      rawInput.strategy || rawInput.allocationStrategy,
      symbols,
      rawInput.constraints || rawInput.strategy?.constraints || rawInput.allocationStrategy?.constraints || {}
    );
    const executionProfile = normalizeExecutionProfile(rawInput.executionProfile || 'baseline');
    const manifest = snapshots.map(snapshot => ({
      symbol: snapshot.symbol,
      snapshotId: snapshot.id,
      hash: snapshot.hash,
      timeframe: snapshot.timeframe,
      firstTimestamp: snapshot.firstTimestamp,
      lastTimestamp: snapshot.lastTimestamp,
      barCount: snapshot.barCount,
      datasetId: snapshot.dataset?.id || null,
      sources: snapshot.sources
    }));
    const normalizedRequest = {
      contract: 'PortfolioBacktestRequest',
      version: 1,
      name,
      startingCash,
      riskFreeRate,
      assets: manifest.map(asset => ({ symbol: asset.symbol, snapshotId: asset.snapshotId })),
      strategy,
      executionProfile
    };
    const strategyHash = hashObject(strategy);
    const manifestHash = hashObject(manifest);
    const executionSettings = {
      signalTiming: 'completed-common-bar',
      executionTiming: 'next-common-bar-open',
      rebalanceOrder: 'sells-before-buys',
      quantityMode: 'whole-shares',
      positionMode: 'long-only-no-leverage',
      executionProfile,
      annualRiskFreeRate: riskFreeRate,
      engine: { id: PORTFOLIO_ENGINE_ID, version: PORTFOLIO_ENGINE_VERSION }
    };
    const createdAt = now().toISOString();
    const id = `pbt_${createdAt.replace(/[-:.TZ]/g, '').slice(0, 17)}_${crypto.randomBytes(4).toString('hex')}`;

    write(() => runSQL(`
      INSERT INTO portfolio_backtest_runs (
        id, record_version, state, name, strategy_type, strategy_hash,
        engine_id, engine_version, timeframe, starting_cash, risk_free_rate,
        request_json, snapshot_manifest_json, snapshot_manifest_hash,
        execution_settings_json, created_at, updated_at, reproduced_from_run_id
      ) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      id,
      PORTFOLIO_RUN_RECORD_VERSION,
      name,
      strategy.type,
      strategyHash,
      PORTFOLIO_ENGINE_ID,
      PORTFOLIO_ENGINE_VERSION,
      snapshots[0].timeframe,
      startingCash,
      riskFreeRate,
      JSON.stringify(normalizedRequest),
      JSON.stringify(manifest),
      manifestHash,
      JSON.stringify(executionSettings),
      createdAt,
      createdAt,
      reproducedFrom
    ]));

    try {
      const startedAt = now().toISOString();
      write(() => runSQL(
        "UPDATE portfolio_backtest_runs SET state = 'running', started_at = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
        [startedAt, startedAt, id]
      ));
      const barsBySymbol = Object.fromEntries(snapshots.map(snapshot => [snapshot.symbol, snapshot.bars]));
      const result = engine.run({
        barsBySymbol,
        strategy,
        startingCash,
        executionProfile,
        riskFreeRate
      });
      const completedAt = now().toISOString();
      const report = {
        contract: 'PortfolioBacktestReport',
        version: 1,
        runId: id,
        generatedAt: completedAt,
        ...(reproducedFrom ? { reproductionOf: reproducedFrom } : {}),
        name,
        startingCash,
        strategy: {
          type: strategy.type,
          hash: strategyHash,
          constraints: strategy.constraints,
          initialWeights: strategy.initialWeights
        },
        executionSettings,
        engine: result.engine,
        marketData: {
          exactlyReproducible: true,
          manifestHash,
          assets: manifest,
          alignment: result.alignment
        },
        metrics: result.metrics,
        warnings: result.warnings,
        benchmark: result.benchmark,
        decisions: result.decisions,
        rebalances: result.rebalances,
        orders: result.orders,
        fills: result.fills,
        roundTrips: result.roundTrips,
        histories: result.histories,
        ending: result.ending,
        assumptions: result.assumptions
      };
      report.markdown = reportMarkdown(report);
      write(() => runSQL(`
        UPDATE portfolio_backtest_runs
        SET state = 'completed', metrics_json = ?, report_json = ?,
            completed_at = ?, updated_at = ?
        WHERE id = ? AND state = 'running'
      `, [JSON.stringify(result.metrics), JSON.stringify(report), completedAt, completedAt, id]));
    } catch (error) {
      const completedAt = now().toISOString();
      write(() => runSQL(`
        UPDATE portfolio_backtest_runs
        SET state = 'failed', failure_code = ?, failure_details = ?,
            completed_at = ?, updated_at = ?
        WHERE id = ? AND state IN ('queued', 'running')
      `, [
        error.apiCode || 'PORTFOLIO_BACKTEST_EXECUTION_FAILED',
        error.message || 'Portfolio backtest execution failed',
        completedAt,
        completedAt,
        id
      ]));
    }
    return getRun(id);
  }

  function reproduceRun(id) {
    const row = queryOne('SELECT * FROM portfolio_backtest_runs WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'PORTFOLIO_BACKTEST_NOT_FOUND', `Portfolio backtest ${id} was not found`);
    const request = parseJson(row.request_json, null);
    if (!request) {
      throw new ServiceError(409, 'PORTFOLIO_RUN_NOT_REPRODUCIBLE', `Portfolio backtest ${id} does not contain its normalized request`);
    }
    return runPortfolioBacktest(request, { reproducedFrom: id });
  }

  return {
    getRun,
    listRuns,
    reproduceRun,
    runPortfolioBacktest
  };
}

module.exports = {
  PORTFOLIO_RUN_RECORD_VERSION,
  createPortfolioBacktestService,
  hashObject,
  reportMarkdown,
  serializePortfolioRun
};
