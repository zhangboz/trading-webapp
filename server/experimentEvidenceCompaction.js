'use strict';

const EXPERIMENT_EVIDENCE_COMPACTION_VERSION = 1;
const EXPERIMENT_EVIDENCE_COMPACTION_MARKER = 'EXPERIMENT_EVIDENCE_COMPACTION_VERSION';

// These roles are reproducible intermediate search evidence. Selected,
// validation, locked-test, and stress rows intentionally remain byte-for-byte
// unchanged so the strongest human-review evidence keeps its full histories.
const COMPACTABLE_ROLES = new Set([
  'sweep-candidate',
  'training-candidate',
  'panel-training-member'
]);

const BULKY_EVIDENCE_FIELDS = new Set([
  'fills',
  'histories',
  'result',
  'roundTrips'
]);

function integer(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function databaseStats(queryAll, queryOne) {
  const total = queryOne(`
    SELECT COUNT(*) AS row_count,
           COALESCE(SUM(LENGTH(CAST(result_json AS BLOB))), 0) AS total_bytes
    FROM experiment_evaluations
  `) || {};
  const rows = queryAll(`
    SELECT role, COUNT(*) AS row_count,
           COALESCE(SUM(LENGTH(CAST(result_json AS BLOB))), 0) AS total_bytes
    FROM experiment_evaluations
    GROUP BY role
    ORDER BY role ASC
  `);
  const eligible = rows
    .filter(row => COMPACTABLE_ROLES.has(String(row.role)))
    .reduce((summary, row) => ({
      rowCount: summary.rowCount + integer(row.row_count),
      totalBytes: summary.totalBytes + integer(row.total_bytes)
    }), { rowCount: 0, totalBytes: 0 });
  return {
    rowCount: integer(total.row_count),
    totalBytes: integer(total.total_bytes),
    eligibleRowCount: eligible.rowCount,
    eligibleBytes: eligible.totalBytes,
    retainedRowCount: integer(total.row_count) - eligible.rowCount,
    retainedBytes: integer(total.total_bytes) - eligible.totalBytes
  };
}

function compactEvidence(evaluation) {
  const compact = {};
  for (const [key, value] of Object.entries(evaluation)) {
    if (!BULKY_EVIDENCE_FIELDS.has(key)) compact[key] = value;
  }
  compact.evidenceRetention = 'compact';
  return compact;
}

function corruptedEvidenceError(id, reason) {
  const error = new Error(`Experiment child evidence ${id} cannot be compacted: ${reason}`);
  error.code = 'EXPERIMENT_EVIDENCE_COMPACTION_CORRUPTED';
  return error;
}

function markerVersion(queryOne) {
  const row = queryOne(
    'SELECT value FROM app_metadata WHERE key = ?',
    [EXPERIMENT_EVIDENCE_COMPACTION_MARKER]
  );
  return integer(row?.value);
}

function resultEnvelope({ state, before, after, compactedRows }) {
  return {
    contract: 'ExperimentEvidenceCompaction',
    version: 1,
    migrationVersion: EXPERIMENT_EVIDENCE_COMPACTION_VERSION,
    marker: EXPERIMENT_EVIDENCE_COMPACTION_MARKER,
    state,
    compactedRows,
    before,
    after,
    reclaimedBytes: Math.max(0, before.totalBytes - after.totalBytes)
  };
}

function compactLegacyExperimentEvidence({
  queryAll,
  queryOne,
  runSQL,
  write
}) {
  if (![queryAll, queryOne, runSQL, write].every(value => typeof value === 'function')) {
    throw new TypeError(
      'Experiment evidence compaction requires queryAll, queryOne, runSQL, and write functions'
    );
  }

  const before = databaseStats(queryAll, queryOne);
  if (markerVersion(queryOne) >= EXPERIMENT_EVIDENCE_COMPACTION_VERSION) {
    return resultEnvelope({
      state: 'already-applied',
      before,
      after: before,
      compactedRows: 0
    });
  }

  const candidates = queryAll(`
    SELECT id, role
    FROM experiment_evaluations
    ORDER BY id ASC
  `).filter(row => COMPACTABLE_ROLES.has(String(row.role)));
  const updates = [];
  for (const candidate of candidates) {
    const row = queryOne(
      'SELECT result_json FROM experiment_evaluations WHERE id = ?',
      [candidate.id]
    );
    if (!row || typeof row.result_json !== 'string') {
      throw corruptedEvidenceError(candidate.id, 'result_json is missing');
    }
    let evaluation;
    try {
      evaluation = JSON.parse(row.result_json);
    } catch {
      throw corruptedEvidenceError(candidate.id, 'result_json is not valid JSON');
    }
    if (!evaluation || typeof evaluation !== 'object' || Array.isArray(evaluation)) {
      throw corruptedEvidenceError(candidate.id, 'result_json must contain an object');
    }
    const compactJson = JSON.stringify(compactEvidence(evaluation));
    if (compactJson !== row.result_json) {
      updates.push({ id: candidate.id, resultJson: compactJson });
    }
  }

  let concurrentlyApplied = false;
  write(() => {
    if (markerVersion(queryOne) >= EXPERIMENT_EVIDENCE_COMPACTION_VERSION) {
      concurrentlyApplied = true;
      return;
    }
    for (const update of updates) {
      runSQL(
        'UPDATE experiment_evaluations SET result_json = ? WHERE id = ?',
        [update.resultJson, update.id]
      );
    }
    runSQL(`
      INSERT INTO app_metadata (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `, [
      EXPERIMENT_EVIDENCE_COMPACTION_MARKER,
      String(EXPERIMENT_EVIDENCE_COMPACTION_VERSION)
    ]);
  });

  const after = databaseStats(queryAll, queryOne);
  return resultEnvelope({
    state: concurrentlyApplied ? 'already-applied' : 'applied',
    before,
    after,
    compactedRows: concurrentlyApplied ? 0 : updates.length
  });
}

module.exports = {
  BULKY_EVIDENCE_FIELDS,
  COMPACTABLE_ROLES,
  EXPERIMENT_EVIDENCE_COMPACTION_MARKER,
  EXPERIMENT_EVIDENCE_COMPACTION_VERSION,
  compactEvidence,
  compactLegacyExperimentEvidence
};
