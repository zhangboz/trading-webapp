'use strict';

const crypto = require('crypto');
const { ENGINE_ID, ENGINE_VERSION, ReferenceBacktestEngine } = require('./backtestEngine');
const { validateBacktestInput, validateRunSettings } = require('./backtestValidation');
const { compileOrThrow, compileStrategy } = require('./strategyLanguage');
const { normalizeParameters } = require('./strategyInterpreter');
const { EXAMPLES } = require('./strategyExamples');

const RECORD_VERSION = 2;

class ServiceError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.apiCode = code;
    if (details) this.details = details;
  }
}

class BacktestNotFoundError extends ServiceError {
  constructor(id) {
    super(404, 'BACKTEST_NOT_FOUND', `Backtest run ${id} was not found`);
  }
}

class StrategyNotFoundError extends ServiceError {
  constructor(id, version) {
    super(404, 'STRATEGY_NOT_FOUND', version == null
      ? `Strategy ${id} was not found`
      : `Strategy ${id} version ${version} was not found`);
  }
}

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function serializeStrategyVersion(row, { includeAst = true, includeSource = true } = {}) {
  if (!row) return null;
  return {
    id: row.strategy_id,
    version: Number(row.version),
    name: row.name,
    description: row.description,
    summary: row.summary || '',
    language: row.language,
    languageVersion: Number(row.language_version),
    contentHash: row.content_hash,
    astHash: row.ast_hash,
    parameterSchema: parseJson(row.parameter_schema_json, {}),
    compilationStatus: row.compilation_status,
    diagnostics: parseJson(row.diagnostics_json, []),
    createdAt: row.created_at,
    ...(includeSource ? { source: row.source_text } : {}),
    ...(includeAst ? { compiled: parseJson(row.canonical_ast_json, null) } : {})
  };
}

function serializeRun(row, { includeReport = true, includeSource = true } = {}) {
  if (!row) return null;
  const run = {
    id: row.id,
    recordVersion: Number(row.record_version),
    state: row.state,
    strategy: {
      id: row.strategy_id,
      version: Number(row.strategy_version),
      name: row.strategy_name || row.strategy_id,
      contentHash: row.strategy_content_hash || null,
      astHash: row.strategy_ast_hash || null,
      language: row.strategy_language || null,
      languageVersion: row.strategy_language_version == null ? null : Number(row.strategy_language_version),
      parameters: parseJson(row.parameters_json, {})
    },
    engine: { id: row.engine_id, version: Number(row.engine_version) },
    symbol: row.symbol,
    timeframe: row.timeframe,
    dateRange: { start: row.start_date, end: row.end_date },
    startingCash: Number(row.starting_cash),
    executionSettings: parseJson(row.execution_settings_json, null),
    data: {
      source: row.data_source || null,
      provenance: parseJson(row.data_provenance_json, null)
    },
    timestamps: {
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at || null,
      completedAt: row.completed_at || null
    },
    metrics: parseJson(row.metrics_json, null),
    failure: row.failure_code ? { code: row.failure_code, message: row.failure_details } : null
  };
  if (includeSource && row.strategy_source_text) {
    run.sourceSnapshot = {
      source: row.strategy_source_text,
      language: row.strategy_language,
      languageVersion: Number(row.strategy_language_version),
      contentHash: row.strategy_content_hash,
      astHash: row.strategy_ast_hash
    };
  }
  if (includeReport) run.report = parseJson(row.report_json, null);
  return run;
}

function percentage(value) {
  return value == null ? 'n/a' : `${(value * 100).toFixed(2)}%`;
}

function reportMarkdown(report) {
  const metrics = report.metrics;
  const fills = report.fills || report.trades || [];
  const lines = [
    `# Backtest report: ${report.strategy.name}`,
    '',
    `- Run: \`${report.runId}\``,
    `- Strategy version: ${report.strategy.version}`,
    `- Source hash: \`${report.strategy.contentHash}\``,
    `- Symbol: ${report.marketData.symbol} (${report.marketData.timeframe})`,
    `- Range: ${report.marketData.firstTimestamp} to ${report.marketData.lastTimestamp}`,
    `- Strategy return: ${percentage(metrics.totalReturn)}`,
    `- Buy-and-hold return: ${percentage(metrics.buyAndHoldReturn)}`,
    `- Maximum drawdown: ${percentage(metrics.maximumDrawdown)}`,
    `- Ending equity: $${metrics.endingEquity.toFixed(2)}`,
    `- Fills: ${metrics.fillCount}; completed round trips: ${metrics.completedRoundTrips}; win rate: ${percentage(metrics.winRate)}`,
    `- Total fees: $${metrics.totalFees.toFixed(2)}`,
    '',
    '## Parameters',
    '',
    '```json',
    JSON.stringify(report.strategy.parameters, null, 2),
    '```',
    '',
    '## Assumptions',
    '',
    ...report.assumptions.map(item => `- ${item}`),
    '',
    '## Data provenance',
    '',
    `Sources: ${report.marketData.sources.join(', ')}. Bars: ${report.marketData.barCount}.`,
    '',
    '## Fill ledger',
    '',
    '| ID | Side | Signal | Executed | Quantity | Price | Fees | Realized P&L |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: |'
  ];
  if (!fills.length) lines.push('| — | No fills | — | — | — | — | — | — |');
  for (const fill of fills) {
    lines.push(`| ${fill.id} | ${fill.side} | ${fill.signalTimestamp} | ${fill.executedAt} | ${fill.quantity} | $${fill.price.toFixed(4)} | $${fill.fees.total.toFixed(2)} | ${fill.realizedPnl == null ? '—' : `$${fill.realizedPnl.toFixed(2)}`} |`);
  }
  lines.push('', '## Exact strategy source', '', `Language: ${report.sourceSnapshot.language} v${report.sourceSnapshot.languageVersion}.`, '', '```text', report.sourceSnapshot.source, '```');
  return lines.join('\n');
}

function uniqueProvenance(bars) {
  const sources = [...new Set(bars.map(bar => bar.source))].sort();
  const records = [];
  const seen = new Set();
  for (const bar of bars) {
    const provenance = { ...(bar.provenance || {}) };
    delete provenance.legacyDate;
    const serialized = JSON.stringify(provenance);
    if (!seen.has(serialized)) {
      seen.add(serialized);
      if (records.length < 20) records.push(provenance);
    }
  }
  return {
    normalizedSchemaVersion: 1,
    sources,
    records,
    recordVariantCount: seen.size,
    barCount: bars.length,
    firstTimestamp: bars[0]?.timestamp || null,
    lastTimestamp: bars.at(-1)?.timestamp || null
  };
}

function createBacktestService({ queryAll, queryOne, runSQL, write, loadMarketBars, now = () => new Date() }) {
  const engine = new ReferenceBacktestEngine();

  function validateSource(source) {
    const result = compileStrategy(source);
    return {
      ok: result.ok,
      language: result.language,
      languageVersion: result.languageVersion,
      sourceHash: result.sourceHash,
      astHash: result.astHash || null,
      diagnostics: result.diagnostics,
      parameterSchema: result.parameterSchema || null,
      compiled: result.compiled
    };
  }

  function getStrategyVersion(id, version) {
    const row = queryOne('SELECT * FROM strategy_versions WHERE strategy_id = ? AND version = ?', [id, Number(version)]);
    const strategy = serializeStrategyVersion(row);
    if (!strategy) throw new StrategyNotFoundError(id, version);
    return strategy;
  }

  function getStrategy(id) {
    const strategy = queryOne('SELECT * FROM strategies WHERE strategy_id = ?', [id]);
    if (!strategy) throw new StrategyNotFoundError(id);
    return {
      id: strategy.strategy_id,
      name: strategy.name,
      description: strategy.description,
      createdAt: strategy.created_at,
      updatedAt: strategy.updated_at,
      versions: queryAll(
        'SELECT * FROM strategy_versions WHERE strategy_id = ? ORDER BY version DESC',
        [id]
      ).map(row => serializeStrategyVersion(row, { includeAst: false, includeSource: false }))
    };
  }

  function listStrategies() {
    const strategies = queryAll('SELECT * FROM strategies ORDER BY updated_at DESC, strategy_id ASC');
    return strategies.map(strategy => {
      const latest = queryOne(
        'SELECT * FROM strategy_versions WHERE strategy_id = ? ORDER BY version DESC LIMIT 1',
        [strategy.strategy_id]
      );
      return {
        id: strategy.strategy_id,
        name: strategy.name,
        description: strategy.description,
        latestVersion: latest ? Number(latest.version) : null,
        latestContentHash: latest?.content_hash || null,
        language: latest?.language || null,
        languageVersion: latest ? Number(latest.language_version) : null,
        compilationStatus: latest?.compilation_status || null,
        createdAt: strategy.created_at,
        updatedAt: strategy.updated_at
      };
    });
  }

  function createStrategyVersion({ source }) {
    const compilation = compileOrThrow(source);
    const program = compilation.compiled;
    const existing = queryOne(
      'SELECT * FROM strategy_versions WHERE strategy_id = ? AND version = ?',
      [program.id, program.strategyVersion]
    );
    if (existing) {
      if (existing.content_hash !== compilation.sourceHash) {
        throw new ServiceError(
          409,
          'STRATEGY_VERSION_CONFLICT',
          `Strategy ${program.id} version ${program.strategyVersion} already exists with different source`,
          [{ existingContentHash: existing.content_hash, submittedContentHash: compilation.sourceHash }]
        );
      }
      return { created: false, strategy: serializeStrategyVersion(existing) };
    }

    const createdAt = now().toISOString();
    write(() => {
      runSQL(`
        INSERT INTO strategies (strategy_id, name, description, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(strategy_id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          updated_at = excluded.updated_at
      `, [program.id, program.metadata.name, program.metadata.description, createdAt, createdAt]);
      runSQL(`
        INSERT INTO strategy_versions (
          strategy_id, version, name, description, summary, source_text,
          language, language_version, canonical_ast_json, content_hash, ast_hash,
          parameter_schema_json, compilation_status, diagnostics_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid', '[]', ?)
      `, [
        program.id,
        program.strategyVersion,
        program.metadata.name,
        program.metadata.description,
        program.metadata.summary || '',
        source,
        compilation.language,
        compilation.languageVersion,
        compilation.canonicalJson,
        compilation.sourceHash,
        compilation.astHash,
        JSON.stringify(compilation.parameterSchema),
        createdAt
      ]);
      runSQL(`
        INSERT OR IGNORE INTO strategy_definitions (
          strategy_id, version, name, description, parameters_schema_json, engine_id
        ) VALUES (?, ?, ?, ?, ?, ?)
      `, [
        program.id,
        program.strategyVersion,
        program.metadata.name,
        program.metadata.description,
        JSON.stringify(compilation.parameterSchema),
        ENGINE_ID
      ]);
    });
    return {
      created: true,
      strategy: getStrategyVersion(program.id, program.strategyVersion)
    };
  }

  function ensureExamples() {
    for (const example of EXAMPLES) createStrategyVersion({ source: example.source });
  }

  function getRun(id, options) {
    const run = serializeRun(queryOne('SELECT * FROM backtest_runs WHERE id = ?', [id]), options);
    if (!run) throw new BacktestNotFoundError(id);
    return run;
  }

  function listRuns(limit = 20) {
    return queryAll('SELECT * FROM backtest_runs ORDER BY created_at DESC, id DESC LIMIT ?', [limit])
      .map(row => serializeRun(row, { includeReport: false, includeSource: false }));
  }

  function verifySnapshot(snapshot) {
    const compilation = compileOrThrow(snapshot.source);
    if (compilation.sourceHash !== snapshot.contentHash || compilation.astHash !== snapshot.astHash) {
      throw new ServiceError(500, 'STRATEGY_SNAPSHOT_INTEGRITY_FAILED', 'Stored strategy source or compiled representation failed its integrity check');
    }
    return compilation;
  }

  function executeSnapshot({ snapshot, settings, parameters, reproducedFrom = null }) {
    const compilation = verifySnapshot(snapshot);
    const normalizedParameters = normalizeParameters(compilation.compiled, parameters);
    const id = `bt_${now().toISOString().replace(/[-:.TZ]/g, '').slice(0, 17)}_${crypto.randomBytes(4).toString('hex')}`;
    const createdAt = now().toISOString();
    const executionSettings = {
      signalTiming: 'completed-bar',
      executionTiming: 'next-bar-open',
      quantityMode: 'whole-shares',
      feeModel: 'application-paper-fees-v1',
      engine: { id: ENGINE_ID, version: ENGINE_VERSION },
      ...(reproducedFrom ? { reproducedFrom } : {})
    };
    const input = {
      strategy: {
        id: snapshot.id,
        version: snapshot.version,
        contentHash: snapshot.contentHash,
        astHash: snapshot.astHash,
        parameters: normalizedParameters
      },
      ...settings,
      executionSettings
    };

    write(() => runSQL(`
      INSERT INTO backtest_runs (
        id, record_version, state, strategy_id, strategy_version,
        strategy_name, strategy_source_text, strategy_language,
        strategy_language_version, strategy_ast_json, strategy_content_hash,
        strategy_ast_hash, engine_id, engine_version, symbol, timeframe,
        start_date, end_date, starting_cash, parameters_json, input_json,
        execution_settings_json, created_at, updated_at
      ) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      id,
      RECORD_VERSION,
      snapshot.id,
      snapshot.version,
      snapshot.name,
      snapshot.source,
      snapshot.language,
      snapshot.languageVersion,
      compilation.canonicalJson,
      snapshot.contentHash,
      snapshot.astHash,
      ENGINE_ID,
      ENGINE_VERSION,
      settings.symbol,
      settings.timeframe,
      settings.startDate,
      settings.endDate,
      settings.startingCash,
      JSON.stringify(normalizedParameters),
      JSON.stringify(input),
      JSON.stringify(executionSettings),
      createdAt,
      createdAt
    ]));

    try {
      const startedAt = now().toISOString();
      write(() => runSQL("UPDATE backtest_runs SET state = 'running', started_at = ?, updated_at = ? WHERE id = ? AND state = 'queued'", [startedAt, startedAt, id]));
      const bars = loadMarketBars(settings);
      if (bars.length < 2) {
        throw new ServiceError(422, 'INSUFFICIENT_MARKET_DATA', `At least two ${settings.timeframe} bars are required for ${settings.symbol} in the requested range`);
      }
      const result = engine.run({
        compiledStrategy: compilation.compiled,
        parameters: normalizedParameters,
        bars,
        startingCash: settings.startingCash
      });
      const provenance = uniqueProvenance(bars);
      const completedAt = now().toISOString();
      const sourceSnapshot = {
        source: snapshot.source,
        language: snapshot.language,
        languageVersion: snapshot.languageVersion,
        contentHash: snapshot.contentHash,
        astHash: snapshot.astHash
      };
      const report = {
        contract: 'Report',
        version: 2,
        runId: id,
        generatedAt: completedAt,
        ...(reproducedFrom ? { reproductionOf: reproducedFrom } : {}),
        strategy: {
          id: snapshot.id,
          version: snapshot.version,
          name: snapshot.name,
          description: snapshot.description,
          parameters: normalizedParameters,
          contentHash: snapshot.contentHash,
          astHash: snapshot.astHash,
          language: snapshot.language,
          languageVersion: snapshot.languageVersion
        },
        sourceSnapshot,
        executionSettings,
        engine: result.engine,
        marketData: {
          symbol: settings.symbol,
          timeframe: settings.timeframe,
          barCount: bars.length,
          firstTimestamp: bars[0].timestamp,
          lastTimestamp: bars.at(-1).timestamp,
          sources: provenance.sources,
          provenance
        },
        startingCash: settings.startingCash,
        metrics: result.metrics,
        benchmark: result.benchmark,
        assumptions: result.assumptions,
        orders: result.orders,
        fills: result.fills,
        trades: result.trades,
        histories: result.histories
      };
      report.markdown = reportMarkdown(report);
      const dataSource = provenance.sources.length === 1 ? provenance.sources[0] : 'mixed';
      write(() => runSQL(`
        UPDATE backtest_runs
        SET state = 'completed', data_source = ?, data_provenance_json = ?,
            metrics_json = ?, report_json = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND state = 'running'
      `, [dataSource, JSON.stringify(provenance), JSON.stringify(result.metrics), JSON.stringify(report), completedAt, completedAt, id]));
    } catch (error) {
      const failedAt = now().toISOString();
      write(() => runSQL(`
        UPDATE backtest_runs
        SET state = 'failed', failure_code = ?, failure_details = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND state IN ('queued', 'running')
      `, [error.apiCode || 'BACKTEST_EXECUTION_FAILED', error.message || 'Backtest execution failed', failedAt, failedAt, id]));
    }
    return getRun(id);
  }

  function runSavedStrategy(rawInput) {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new ServiceError(400, 'INVALID_BACKTEST_INPUT', 'Backtest input must be a JSON object');
    }
    const strategyId = String(rawInput.strategyId || rawInput.strategy?.id || '').trim();
    const version = Number(rawInput.strategyVersion ?? rawInput.strategy?.version);
    if (!strategyId || !Number.isInteger(version) || version < 1) {
      throw new ServiceError(400, 'INVALID_STRATEGY_REFERENCE', 'strategyId and a positive integer strategyVersion are required');
    }
    const strategy = getStrategyVersion(strategyId, version);
    const settings = validateRunSettings(rawInput);
    return executeSnapshot({
      snapshot: {
        id: strategy.id,
        version: strategy.version,
        name: strategy.name,
        description: strategy.description,
        source: strategy.source,
        language: strategy.language,
        languageVersion: strategy.languageVersion,
        contentHash: strategy.contentHash,
        astHash: strategy.astHash
      },
      settings,
      parameters: rawInput.parameters ?? rawInput.strategy?.parameters ?? {}
    });
  }

  function runBacktest(rawInput) {
    const legacy = validateBacktestInput(rawInput);
    return runSavedStrategy({
      strategyId: legacy.strategy.id,
      strategyVersion: legacy.strategy.version,
      parameters: legacy.strategy.parameters,
      symbol: legacy.symbol,
      startDate: legacy.startDate,
      endDate: legacy.endDate,
      timeframe: legacy.timeframe,
      startingCash: legacy.startingCash
    });
  }

  function reproduceRun(id) {
    const row = queryOne('SELECT * FROM backtest_runs WHERE id = ?', [id]);
    if (!row) throw new BacktestNotFoundError(id);
    if (!row.strategy_source_text || !row.strategy_content_hash || !row.strategy_ast_hash) {
      throw new ServiceError(409, 'RUN_NOT_REPRODUCIBLE', 'This legacy run does not contain a v2 source snapshot');
    }
    const settings = validateRunSettings({
      symbol: row.symbol,
      startDate: row.start_date,
      endDate: row.end_date,
      timeframe: row.timeframe,
      startingCash: Number(row.starting_cash)
    });
    return executeSnapshot({
      snapshot: {
        id: row.strategy_id,
        version: Number(row.strategy_version),
        name: row.strategy_name,
        description: parseJson(row.report_json, {})?.strategy?.description || '',
        source: row.strategy_source_text,
        language: row.strategy_language,
        languageVersion: Number(row.strategy_language_version),
        contentHash: row.strategy_content_hash,
        astHash: row.strategy_ast_hash
      },
      settings,
      parameters: parseJson(row.parameters_json, {}),
      reproducedFrom: id
    });
  }

  ensureExamples();

  return {
    createStrategyVersion,
    getRun,
    getStrategy,
    getStrategyVersion,
    listRuns,
    listStrategies,
    reproduceRun,
    runBacktest,
    runSavedStrategy,
    validateSource
  };
}

module.exports = {
  BacktestNotFoundError,
  RECORD_VERSION,
  ServiceError,
  StrategyNotFoundError,
  createBacktestService,
  reportMarkdown,
  serializeRun,
  serializeStrategyVersion
};
