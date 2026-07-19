'use strict';

const { STRATEGIES } = require('./backtestValidation');

function tableColumns(db, table) {
  const result = db.exec(`PRAGMA table_info(${table})`);
  if (!result.length) return new Set();
  const nameIndex = result[0].columns.indexOf('name');
  return new Set(result[0].values.map(row => row[nameIndex]));
}

function ensureColumn(db, table, name, definition) {
  if (!tableColumns(db, table).has(name)) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

function applyBacktestSchema(db) {
  ensureColumn(db, 'price_cache', 'timestamp', 'TEXT');
  ensureColumn(db, 'price_cache', 'timeframe', "TEXT NOT NULL DEFAULT '1d'");
  ensureColumn(db, 'price_cache', 'provenance', "TEXT NOT NULL DEFAULT '{}'");

  db.run(`
    UPDATE price_cache
    SET timestamp = CASE
      WHEN length(date) = 10 THEN date || 'T00:00:00.000Z'
      ELSE date
    END
    WHERE timestamp IS NULL OR timestamp = ''
  `);
  db.run("UPDATE price_cache SET timeframe = '1d' WHERE timeframe IS NULL OR timeframe = ''");
  db.run(`
    UPDATE price_cache
    SET provenance = '{"migration":"backtesting-foundation-v1","normalizedFrom":"legacy-daily-cache"}'
    WHERE timeframe = '1d'
      AND (provenance IS NULL OR provenance = '' OR provenance = '{}')
  `);
  db.run(`
    UPDATE price_cache
    SET provenance = '{"migration":"programmable-workbench-v2","normalizedFrom":"unattributed-non-daily-bar"}'
    WHERE timeframe <> '1d'
      AND (provenance IS NULL OR provenance = '' OR provenance = '{}')
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS strategy_definitions (
      strategy_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      parameters_schema_json TEXT NOT NULL,
      engine_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (strategy_id, version)
    );

    CREATE TABLE IF NOT EXISTS backtest_runs (
      id TEXT PRIMARY KEY,
      record_version INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed')),
      strategy_id TEXT NOT NULL,
      strategy_version INTEGER NOT NULL,
      engine_id TEXT NOT NULL,
      engine_version INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      starting_cash REAL NOT NULL,
      parameters_json TEXT NOT NULL,
      input_json TEXT NOT NULL,
      data_source TEXT,
      data_provenance_json TEXT,
      metrics_json TEXT,
      report_json TEXT,
      failure_code TEXT,
      failure_details TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      FOREIGN KEY (strategy_id, strategy_version)
        REFERENCES strategy_definitions(strategy_id, version)
    );

    CREATE TABLE IF NOT EXISTS strategies (
      strategy_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS strategy_versions (
      strategy_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      summary TEXT,
      source_text TEXT NOT NULL,
      language TEXT NOT NULL,
      language_version INTEGER NOT NULL,
      canonical_ast_json TEXT,
      content_hash TEXT NOT NULL,
      ast_hash TEXT,
      parameter_schema_json TEXT NOT NULL,
      compilation_status TEXT NOT NULL CHECK(compilation_status IN ('valid', 'invalid')),
      diagnostics_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (strategy_id, version),
      FOREIGN KEY (strategy_id) REFERENCES strategies(strategy_id)
    );

    CREATE TABLE IF NOT EXISTS market_data_snapshots (
      id TEXT PRIMARY KEY,
      contract_version INTEGER NOT NULL,
      canonical_hash TEXT NOT NULL UNIQUE,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      first_timestamp TEXT,
      last_timestamp TEXT,
      bar_count INTEGER NOT NULL,
      sources_json TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      canonicalization_version INTEGER NOT NULL,
      storage_encoding TEXT NOT NULL,
      compressed_bars_base64 TEXT NOT NULL,
      uncompressed_bytes INTEGER NOT NULL,
      compressed_bytes INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS experiment_specs (
      id TEXT PRIMARY KEY,
      contract_version INTEGER NOT NULL,
      spec_hash TEXT NOT NULL UNIQUE,
      spec_json TEXT NOT NULL,
      strategy_source_text TEXT NOT NULL,
      strategy_ast_json TEXT NOT NULL,
      market_data_snapshot_id TEXT NOT NULL,
      market_data_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS experiments (
      id TEXT PRIMARY KEY,
      record_version INTEGER NOT NULL,
      spec_id TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed', 'cancelling', 'cancelled')),
      completed_evaluations INTEGER NOT NULL DEFAULT 0,
      total_evaluations INTEGER NOT NULL,
      progress_percentage REAL NOT NULL DEFAULT 0,
      current_work_json TEXT,
      request_json TEXT NOT NULL,
      result_json TEXT,
      report_json TEXT,
      failure_code TEXT,
      failure_message TEXT,
      failure_details_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      cancel_requested_at TEXT,
      recovery_count INTEGER NOT NULL DEFAULT 0,
      reproduced_from_experiment_id TEXT,
      FOREIGN KEY (spec_id) REFERENCES experiment_specs(id)
    );

    CREATE TABLE IF NOT EXISTS experiment_evaluations (
      id TEXT PRIMARY KEY,
      experiment_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      role TEXT NOT NULL,
      fold INTEGER,
      candidate_index INTEGER,
      parameters_json TEXT NOT NULL,
      execution_profile_json TEXT NOT NULL,
      data_json TEXT NOT NULL,
      metrics_json TEXT NOT NULL,
      warnings_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(experiment_id, sequence),
      FOREIGN KEY (experiment_id) REFERENCES experiments(id)
    );

    CREATE INDEX IF NOT EXISTS idx_price_cache_normalized
      ON price_cache(symbol, timeframe, timestamp);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_price_cache_bar_identity
      ON price_cache(symbol, timeframe, timestamp, source);
    CREATE INDEX IF NOT EXISTS idx_backtest_runs_recent
      ON backtest_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_backtest_runs_state
      ON backtest_runs(state, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_strategy_versions_recent
      ON strategy_versions(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_market_data_snapshots_lookup
      ON market_data_snapshots(symbol, timeframe, first_timestamp, last_timestamp);
    CREATE INDEX IF NOT EXISTS idx_experiments_recent
      ON experiments(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_experiments_queue
      ON experiments(state, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_experiment_evaluations_parent
      ON experiment_evaluations(experiment_id, sequence);
  `);

  const runSnapshotColumns = [
    ['strategy_name', 'TEXT'],
    ['strategy_source_text', 'TEXT'],
    ['strategy_language', 'TEXT'],
    ['strategy_language_version', 'INTEGER'],
    ['strategy_ast_json', 'TEXT'],
    ['strategy_content_hash', 'TEXT'],
    ['strategy_ast_hash', 'TEXT'],
    ['execution_settings_json', 'TEXT'],
    ['market_data_snapshot_id', 'TEXT'],
    ['market_data_hash', 'TEXT']
  ];
  for (const [name, definition] of runSnapshotColumns) {
    ensureColumn(db, 'backtest_runs', name, definition);
  }

  const insert = db.prepare(`
    INSERT OR IGNORE INTO strategy_definitions (
      strategy_id, version, name, description, parameters_schema_json, engine_id
    ) VALUES (?, ?, ?, ?, ?, 'reference')
  `);
  try {
    insert.run([
      STRATEGIES['sma-crossover'].id,
      STRATEGIES['sma-crossover'].version,
      STRATEGIES['sma-crossover'].name,
      'Long-only SMA crossover using completed-bar signals and next-bar-open execution.',
      JSON.stringify({
        type: 'object',
        additionalProperties: false,
        required: ['fastPeriod', 'slowPeriod'],
        properties: {
          fastPeriod: { type: 'integer', minimum: 2, maximum: 500 },
          slowPeriod: { type: 'integer', minimum: 2, maximum: 500 }
        }
      })
    ]);
    insert.run([
      STRATEGIES['buy-and-hold'].id,
      STRATEGIES['buy-and-hold'].version,
      STRATEGIES['buy-and-hold'].name,
      'Long-only buy-and-hold example using next-bar-open execution.',
      JSON.stringify({ type: 'object', additionalProperties: false, properties: {} })
    ]);
  } finally {
    insert.free();
  }
}

module.exports = { applyBacktestSchema, ensureColumn, tableColumns };
