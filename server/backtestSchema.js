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
      summary_json TEXT,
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
      lease_owner TEXT,
      lease_expires_at TEXT,
      heartbeat_at TEXT,
      FOREIGN KEY (spec_id) REFERENCES experiment_specs(id)
    );

    CREATE TABLE IF NOT EXISTS experiment_evaluations (
      id TEXT PRIMARY KEY,
      experiment_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      role TEXT NOT NULL,
      fold INTEGER,
      candidate_index INTEGER,
      symbol TEXT,
      category TEXT,
      evidence_hash TEXT,
      benchmark_verdict TEXT,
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

    CREATE TABLE IF NOT EXISTS portfolio_backtest_runs (
      id TEXT PRIMARY KEY,
      record_version INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed')),
      name TEXT NOT NULL,
      strategy_type TEXT NOT NULL,
      strategy_hash TEXT NOT NULL,
      engine_id TEXT NOT NULL,
      engine_version INTEGER NOT NULL,
      timeframe TEXT NOT NULL,
      starting_cash REAL NOT NULL,
      risk_free_rate REAL NOT NULL,
      request_json TEXT NOT NULL,
      snapshot_manifest_json TEXT NOT NULL,
      snapshot_manifest_hash TEXT NOT NULL,
      execution_settings_json TEXT NOT NULL,
      metrics_json TEXT,
      report_json TEXT,
      failure_code TEXT,
      failure_details TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      reproduced_from_run_id TEXT
    );

    CREATE TABLE IF NOT EXISTS market_data_ingestion_previews (
      id TEXT PRIMARY KEY,
      contract_version INTEGER NOT NULL,
      provider_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      ingestion_json TEXT NOT NULL,
      quality_report_json TEXT NOT NULL,
      bars_encoding TEXT NOT NULL,
      compressed_bars_base64 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS market_datasets (
      id TEXT PRIMARY KEY,
      record_version INTEGER NOT NULL,
      name TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('ready', 'quarantined')),
      provider_id TEXT NOT NULL,
      provider_version INTEGER NOT NULL,
      provider_kind TEXT NOT NULL,
      provider_label TEXT NOT NULL,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      timezone TEXT NOT NULL,
      session TEXT NOT NULL,
      adjustment_status TEXT NOT NULL,
      requested_start_date TEXT NOT NULL,
      requested_end_date TEXT NOT NULL,
      available_start_timestamp TEXT,
      available_end_timestamp TEXT,
      bar_count INTEGER NOT NULL,
      expected_bar_count INTEGER NOT NULL,
      missing_bar_count INTEGER NOT NULL,
      retrieved_at TEXT NOT NULL,
      dataset_identity TEXT NOT NULL,
      raw_payload_hash TEXT NOT NULL,
      provider_metadata_json TEXT NOT NULL,
      quality_report_json TEXT NOT NULL,
      current_revision_id TEXT,
      current_snapshot_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(provider_id, dataset_identity)
    );

    CREATE TABLE IF NOT EXISTS market_dataset_revisions (
      id TEXT PRIMARY KEY,
      dataset_id TEXT NOT NULL,
      revision_number INTEGER NOT NULL,
      provider_id TEXT NOT NULL,
      provider_version INTEGER NOT NULL,
      dataset_identity TEXT NOT NULL,
      raw_payload_hash TEXT NOT NULL,
      requested_start_date TEXT NOT NULL,
      requested_end_date TEXT NOT NULL,
      available_start_timestamp TEXT,
      available_end_timestamp TEXT,
      bar_count INTEGER NOT NULL,
      retrieved_at TEXT NOT NULL,
      provider_metadata_json TEXT NOT NULL,
      quality_report_json TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(dataset_id, revision_number),
      UNIQUE(dataset_id, dataset_identity),
      FOREIGN KEY (dataset_id) REFERENCES market_datasets(id),
      FOREIGN KEY (snapshot_id) REFERENCES market_data_snapshots(id)
    );

    CREATE TABLE IF NOT EXISTS market_dataset_bars (
      revision_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      source TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      PRIMARY KEY (revision_id, timestamp),
      FOREIGN KEY (revision_id) REFERENCES market_dataset_revisions(id)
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
    CREATE INDEX IF NOT EXISTS idx_portfolio_backtest_runs_recent
      ON portfolio_backtest_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_portfolio_backtest_runs_state
      ON portfolio_backtest_runs(state, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_market_datasets_recent
      ON market_datasets(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_market_datasets_identity
      ON market_datasets(symbol, timeframe, provider_kind);
    CREATE INDEX IF NOT EXISTS idx_market_dataset_revisions_parent
      ON market_dataset_revisions(dataset_id, revision_number DESC);
    CREATE INDEX IF NOT EXISTS idx_market_dataset_bars_revision
      ON market_dataset_bars(revision_id, timestamp);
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
  ensureColumn(db, 'backtest_runs', 'market_dataset_id', 'TEXT');

  const snapshotMetadataColumns = [
    ['origin_dataset_id', 'TEXT'],
    ['provider_id', 'TEXT'],
    ['provider_kind', 'TEXT'],
    ['adjustment_status', 'TEXT'],
    ['dataset_identity', 'TEXT'],
    ['retrieved_at', 'TEXT'],
    ['quality_report_json', 'TEXT'],
    ['provider_metadata_json', 'TEXT']
  ];
  for (const [name, definition] of snapshotMetadataColumns) {
    ensureColumn(db, 'market_data_snapshots', name, definition);
  }
  const experimentCoordinationColumns = [
    ['summary_json', 'TEXT'],
    ['lease_owner', 'TEXT'],
    ['lease_expires_at', 'TEXT'],
    ['heartbeat_at', 'TEXT']
  ];
  for (const [name, definition] of experimentCoordinationColumns) {
    ensureColumn(db, 'experiments', name, definition);
  }
  const experimentEvaluationEvidenceColumns = [
    ['symbol', 'TEXT'],
    ['category', 'TEXT'],
    ['evidence_hash', 'TEXT'],
    ['benchmark_verdict', 'TEXT']
  ];
  for (const [name, definition] of experimentEvaluationEvidenceColumns) {
    ensureColumn(db, 'experiment_evaluations', name, definition);
  }
  db.run('CREATE INDEX IF NOT EXISTS idx_experiments_lease ON experiments(state, lease_expires_at)');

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
