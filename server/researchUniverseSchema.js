'use strict';

function applyResearchUniverseSchema(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS research_universe_definitions (
      id TEXT PRIMARY KEY,
      contract_version INTEGER NOT NULL,
      canonical_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS universe_acquisition_plans (
      id TEXT PRIMARY KEY,
      contract_version INTEGER NOT NULL,
      plan_hash TEXT NOT NULL UNIQUE,
      definition_id TEXT NOT NULL,
      definition_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('planned', 'running', 'completed', 'partial', 'failed')),
      plan_json TEXT NOT NULL,
      snapshot_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      FOREIGN KEY (definition_id) REFERENCES research_universe_definitions(id)
    );

    CREATE TABLE IF NOT EXISTS universe_acquisition_members (
      plan_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('member', 'support')),
      category TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending', 'running', 'completed', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      request_json TEXT NOT NULL,
      estimate_json TEXT NOT NULL,
      dataset_id TEXT,
      revision_id TEXT,
      snapshot_id TEXT,
      snapshot_hash TEXT,
      result_json TEXT,
      error_code TEXT,
      error_message TEXT,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plan_id, ordinal),
      UNIQUE(plan_id, symbol),
      FOREIGN KEY (plan_id) REFERENCES universe_acquisition_plans(id)
    );

    CREATE TABLE IF NOT EXISTS universe_snapshots (
      id TEXT PRIMARY KEY,
      contract_version INTEGER NOT NULL,
      canonical_hash TEXT NOT NULL UNIQUE,
      definition_id TEXT NOT NULL,
      definition_hash TEXT NOT NULL,
      acquisition_plan_id TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (definition_id) REFERENCES research_universe_definitions(id),
      FOREIGN KEY (acquisition_plan_id) REFERENCES universe_acquisition_plans(id)
    );

    CREATE INDEX IF NOT EXISTS idx_universe_acquisition_plans_recent
      ON universe_acquisition_plans(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_universe_acquisition_members_state
      ON universe_acquisition_members(plan_id, state, ordinal);
    CREATE INDEX IF NOT EXISTS idx_universe_snapshots_definition
      ON universe_snapshots(definition_id, created_at DESC);
  `);
}

module.exports = { applyResearchUniverseSchema };
