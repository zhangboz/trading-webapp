'use strict';

function applyTiingoCacheSchema(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS tiingo_cache_bars (
      symbol TEXT NOT NULL,
      session_date TEXT NOT NULL,
      raw_open REAL NOT NULL,
      raw_high REAL NOT NULL,
      raw_low REAL NOT NULL,
      raw_close REAL NOT NULL,
      raw_volume REAL NOT NULL,
      adjusted_open REAL NOT NULL,
      adjusted_high REAL NOT NULL,
      adjusted_low REAL NOT NULL,
      adjusted_close REAL NOT NULL,
      adjusted_volume REAL NOT NULL,
      split_factor REAL,
      dividend_cash REAL,
      retrieved_at TEXT NOT NULL,
      adapter_version INTEGER NOT NULL,
      response_hash TEXT NOT NULL,
      acquisition_id TEXT NOT NULL,
      row_hash TEXT NOT NULL,
      PRIMARY KEY (symbol, session_date)
    );

    CREATE TABLE IF NOT EXISTS tiingo_cache_acquisitions (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      symbol TEXT NOT NULL,
      requested_start_date TEXT NOT NULL,
      requested_end_date TEXT NOT NULL,
      retrieved_at TEXT NOT NULL,
      adapter_version INTEGER NOT NULL,
      response_hash TEXT NOT NULL,
      response_bytes INTEGER NOT NULL,
      response_row_count INTEGER NOT NULL,
      sanitized_status_json TEXT NOT NULL,
      change_summary_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tiingo_request_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_time TEXT NOT NULL,
      provider TEXT NOT NULL,
      symbol TEXT NOT NULL,
      requested_start_date TEXT NOT NULL,
      requested_end_date TEXT NOT NULL,
      mode TEXT NOT NULL,
      cache_status TEXT NOT NULL,
      upstream_request_count INTEGER NOT NULL,
      status TEXT NOT NULL,
      rate_limit_status TEXT,
      response_bytes INTEGER NOT NULL DEFAULT 0,
      response_hash TEXT,
      retry_decision TEXT NOT NULL,
      retry_after_until TEXT,
      new_symbol INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_tiingo_cache_bars_symbol_date
      ON tiingo_cache_bars(symbol, session_date);
    CREATE INDEX IF NOT EXISTS idx_tiingo_acquisitions_symbol_range
      ON tiingo_cache_acquisitions(symbol, requested_start_date, requested_end_date);
    CREATE INDEX IF NOT EXISTS idx_tiingo_ledger_time
      ON tiingo_request_ledger(request_time);
    CREATE INDEX IF NOT EXISTS idx_tiingo_ledger_symbol_time
      ON tiingo_request_ledger(symbol, request_time);
  `);
}

module.exports = { applyTiingoCacheSchema };
