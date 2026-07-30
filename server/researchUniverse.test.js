'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const initSqlJs = require('sql.js');
const { ServiceError } = require('./backtestService');
const { applyBacktestSchema } = require('./backtestSchema');
const {
  CROSS_ASSET_ETF_CORE_V1,
  MAX_PROJECTED_RESPONSE_BYTES,
  MAX_UNIVERSE_SERIES,
  createResearchUniverseDefinition
} = require('./researchUniverse');
const { applyResearchUniverseSchema } = require('./researchUniverseSchema');
const { createResearchUniverseService } = require('./researchUniverseService');

function queryFunctions(database) {
  const queryAll = (sql, params = []) => {
    const statement = database.prepare(sql);
    try {
      statement.bind(params);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally {
      statement.free();
    }
  };
  const queryOne = (sql, params = []) => queryAll(sql, params)[0] || null;
  const runSQL = (sql, params = []) => database.run(sql, params);
  const write = work => {
    database.run('BEGIN IMMEDIATE');
    try {
      const result = work();
      database.run('COMMIT');
      return result;
    } catch (error) {
      database.run('ROLLBACK');
      throw error;
    }
  };
  return { queryAll, queryOne, runSQL, write };
}

async function harness({
  projectedBytes = 512 * 1024,
  upstreamRequests = 1,
  failureSymbols = [],
  syntheticSymbols = []
} = {}) {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`CREATE TABLE price_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, date TEXT NOT NULL,
    open REAL, high REAL, low REAL, close REAL, volume REAL, source TEXT DEFAULT 'fixture',
    UNIQUE(symbol, date, source)
  )`);
  applyBacktestSchema(database);
  applyResearchUniverseSchema(database);
  const db = queryFunctions(database);
  const estimates = [];
  const acquisitions = [];
  const failing = new Set(failureSymbols);
  const synthetic = new Set(syntheticSymbols);
  let active = 0;
  let maximumActive = 0;
  const tiingoCacheService = {
    estimate(input) {
      estimates.push({ ...input });
      return {
        contract: 'TiingoIngestionEstimate',
        version: 1,
        estimatedUpstreamRequests: upstreamRequests,
        estimatedNewSymbols: upstreamRequests ? 1 : 0,
        projectedResponseBytes: projectedBytes,
        networkIntervals: upstreamRequests ? [{
          startDate: input.startDate,
          endDate: input.endDate
        }] : [],
        cachedBarCount: upstreamRequests ? 0 : 4_000,
        fullyCovered: upstreamRequests === 0,
        allowedByLocalBudget: true,
        blockingReasons: []
      };
    }
  };

  function snapshotEvidence(symbol) {
    const snapshotHash = crypto.createHash('sha256').update(`snapshot:${symbol}`).digest('hex');
    const snapshotId = `mds_${snapshotHash.slice(0, 24)}`;
    const datasetId = `ds_${symbol.toLowerCase()}`;
    const revisionId = `dsrev_${symbol.toLowerCase()}_1`;
    if (!db.queryOne('SELECT id FROM market_data_snapshots WHERE id = ?', [snapshotId])) {
      db.runSQL(`INSERT INTO market_data_snapshots (
        id, contract_version, canonical_hash, symbol, timeframe, first_timestamp,
        last_timestamp, bar_count, sources_json, provenance_json, created_at,
        canonicalization_version, storage_encoding, compressed_bars_base64,
        uncompressed_bytes, compressed_bytes
      ) VALUES (?, 1, ?, ?, '1d', '2010-01-04T00:00:00.000Z',
        '2026-07-28T00:00:00.000Z', 4000, '["fixture"]', '[]',
        '2026-07-29T12:00:00.000Z', 1, 'fixture', '', 0, 0)`, [
        snapshotId,
        snapshotHash,
        symbol
      ]);
      db.runSQL(`INSERT INTO market_dataset_revisions (
        id, dataset_id, revision_number, provider_id, provider_version,
        dataset_identity, raw_payload_hash, requested_start_date, requested_end_date,
        available_start_timestamp, available_end_timestamp, bar_count, retrieved_at,
        provider_metadata_json, quality_report_json, snapshot_id, snapshot_hash, created_at
      ) VALUES (?, ?, 1, 'tiingo-eod', 2, ?, ?, '2010-01-01', '2026-07-28',
        '2010-01-04T00:00:00.000Z', '2026-07-28T00:00:00.000Z', 4000,
        '2026-07-29T12:00:00.000Z', '{}', '{"valid":true}', ?, ?,
        '2026-07-29T12:00:00.000Z')`, [
        revisionId,
        datasetId,
        `tiingo:${symbol}:fixture`,
        crypto.createHash('sha256').update(`payload:${symbol}`).digest('hex'),
        snapshotId,
        snapshotHash
      ]);
    }
    return { datasetId, revisionId, snapshotId, snapshotHash };
  }

  const datasetService = {
    async syncTiingoDataset(input) {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      acquisitions.push({ ...input });
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
      if (failing.has(input.symbol)) {
        throw new ServiceError(502, 'MOCK_PROVIDER_FAILURE', `Mock provider failed for ${input.symbol}`);
      }
      const evidence = snapshotEvidence(input.symbol);
      const providerKind = synthetic.has(input.symbol) ? 'demo' : 'real-provider';
      return {
        dataset: {
          contract: 'MarketDataset',
          version: 1,
          id: evidence.datasetId,
          name: input.name,
          state: 'ready',
          sourceBadge: providerKind === 'demo' ? 'Demo' : 'Public external / real historical',
          provider: {
            id: providerKind === 'demo' ? 'deterministic-demo' : 'tiingo-eod',
            adapterVersion: 2,
            kind: providerKind,
            label: 'Mock provider'
          },
          symbol: input.symbol,
          timeframe: input.timeframe,
          adjustmentStatus: input.adjustmentStatus,
          requestedRange: { startDate: input.startDate, endDate: input.endDate },
          availableRange: {
            firstTimestamp: '2010-01-04T00:00:00.000Z',
            lastTimestamp: '2026-07-28T00:00:00.000Z',
            barCount: 4_000
          },
          retrievedAt: '2026-07-29T12:00:00.000Z',
          datasetIdentity: `tiingo:${input.symbol}:fixture`,
          quality: { status: 'ready', valid: true, errorCount: 0, warningCount: 0 },
          currentRevisionId: evidence.revisionId,
          currentSnapshot: { id: evidence.snapshotId, hash: evidence.snapshotHash }
        }
      };
    }
  };
  const service = createResearchUniverseService({
    ...db,
    datasetService,
    tiingoCacheService,
    now: () => new Date('2026-07-29T12:00:00.000Z')
  });
  return {
    database,
    ...db,
    service,
    estimates,
    acquisitions,
    failing,
    synthetic,
    maximumActive: () => maximumActive
  };
}

function customUniverse(id, symbols, { supportSeries = [] } = {}) {
  return {
    id,
    name: `Universe ${id}`,
    description: 'A deterministic universe used by the research-universe service test suite.',
    timeframe: '1d',
    provider: {
      id: 'tiingo-eod',
      kind: 'real-provider',
      adjustmentStatus: 'provider-adjusted'
    },
    requestedRange: { startDate: '2010-01-01', endDate: '2026-07-28' },
    members: symbols.map((symbol, index) => ({
      symbol,
      name: `Member ${index + 1}`,
      category: 'test-assets'
    })),
    supportSeries
  };
}

test('cross-asset-etf-core-v1 is an exact deterministic 15-member definition with BIL support', () => {
  assert.equal(CROSS_ASSET_ETF_CORE_V1.contract, 'ResearchUniverseDefinition');
  assert.equal(CROSS_ASSET_ETF_CORE_V1.version, 1);
  assert.equal(CROSS_ASSET_ETF_CORE_V1.id, 'cross-asset-etf-core-v1');
  assert.deepEqual(
    CROSS_ASSET_ETF_CORE_V1.members.map(item => item.symbol),
    ['SPY', 'QQQ', 'IWM', 'VTI', 'EFA', 'EEM', 'TLT', 'SHY', 'TIP', 'AGG', 'LQD', 'HYG', 'GLD', 'DBC', 'VNQ']
  );
  assert.deepEqual(CROSS_ASSET_ETF_CORE_V1.supportSeries.map(item => item.symbol), ['BIL']);
  assert.equal(CROSS_ASSET_ETF_CORE_V1.supportSeries[0].optional, true);
  assert.equal(CROSS_ASSET_ETF_CORE_V1.hash.length, 64);
  assert.deepEqual(createResearchUniverseDefinition(CROSS_ASSET_ETF_CORE_V1), CROSS_ASSET_ETF_CORE_V1);
});

test('definition validation rejects duplicates, synthetic providers, and more than 50 total series', () => {
  assert.throws(
    () => createResearchUniverseDefinition(customUniverse('duplicate-v1', ['SPY', 'SPY'])),
    error => error.apiCode === 'DUPLICATE_UNIVERSE_SYMBOL'
  );
  assert.throws(
    () => createResearchUniverseDefinition({
      ...customUniverse('synthetic-v1', ['SPY']),
      provider: { id: 'demo', kind: 'demo', adjustmentStatus: 'demo' }
    }),
    error => error.apiCode === 'SYNTHETIC_UNIVERSE_PROVIDER_FORBIDDEN'
  );
  const symbols = Array.from({ length: MAX_UNIVERSE_SERIES }, (_, index) => `A${index}`);
  assert.throws(
    () => createResearchUniverseDefinition(customUniverse('too-large-v1', symbols, {
      supportSeries: [{
        symbol: 'ZZZ',
        name: 'Extra support',
        category: 'support',
        purpose: 'Exceeds the combined series limit'
      }]
    })),
    error => error.apiCode === 'UNIVERSE_MEMBER_LIMIT_EXCEEDED'
  );
});

test('planning is side-effect-free, reports estimates, and enforces hard request and byte limits', async () => {
  const h = await harness();
  try {
    const plan = await h.service.planAcquisition('cross-asset-etf-core-v1');
    assert.equal(plan.contract, 'UniverseAcquisitionPlan');
    assert.equal(plan.version, 1);
    assert.equal(plan.series.length, 16);
    assert.equal(plan.summary.memberCount, 15);
    assert.equal(plan.summary.supportSeriesCount, 1);
    assert.equal(plan.summary.projectedUpstreamRequests, 16);
    assert.equal(plan.summary.canAcquire, true);
    assert.equal(plan.hash.length, 64);
    assert.equal(h.estimates.length, 16);
    assert.equal(h.queryOne('SELECT COUNT(*) AS count FROM research_universe_definitions').count, 0);
    assert.equal(h.queryOne('SELECT COUNT(*) AS count FROM universe_acquisition_plans').count, 0);
  } finally {
    h.database.close();
  }

  const overBytes = await harness({ projectedBytes: Math.floor(MAX_PROJECTED_RESPONSE_BYTES / 16) + 1 });
  try {
    const plan = await overBytes.service.planAcquisition('cross-asset-etf-core-v1');
    assert.equal(plan.summary.canAcquire, false);
    assert.ok(plan.summary.blockingReasons.includes('projected-response-byte-limit'));
    await assert.rejects(
      overBytes.service.acquire(plan, { safetyGate: () => true }),
      error => error.apiCode === 'UNIVERSE_ACQUISITION_PLAN_BLOCKED'
    );
    assert.equal(overBytes.acquisitions.length, 0);
  } finally {
    overBytes.database.close();
  }

  const overRequests = await harness({ upstreamRequests: 2 });
  try {
    const plan = await overRequests.service.planAcquisition('cross-asset-etf-core-v1');
    assert.equal(plan.summary.canAcquire, false);
    assert.ok(plan.summary.blockingReasons.includes('projected-upstream-request-limit'));
  } finally {
    overRequests.database.close();
  }
});

test('reviewed acquisition plans can be persisted and resumed by plan ID', async () => {
  const h = await harness({ upstreamRequests: 0, projectedBytes: 0 });
  try {
    const plan = await h.service.createAcquisitionPlan('cross-asset-etf-core-v1');
    assert.equal(
      h.queryOne('SELECT COUNT(*) AS count FROM universe_acquisition_plans WHERE id = ?', [plan.id]).count,
      1
    );
    assert.equal(
      h.queryOne('SELECT COUNT(*) AS count FROM universe_acquisition_members WHERE plan_id = ?', [plan.id]).count,
      16
    );

    const result = await h.service.acquire(plan.id, { safetyGate: () => true });
    assert.equal(result.state, 'completed');
    assert.equal(result.id, plan.id);
    assert.equal(result.snapshot.members.length, 15);
  } finally {
    h.database.close();
  }
});

test('acquisition requires a caller safety gate before any persistent or provider action', async () => {
  const h = await harness({ upstreamRequests: 0, projectedBytes: 0 });
  try {
    const plan = await h.service.planAcquisition('cross-asset-etf-core-v1');
    await assert.rejects(
      h.service.acquire(plan),
      error => error.apiCode === 'UNIVERSE_ACQUISITION_NOT_AUTHORIZED'
    );
    await assert.rejects(
      h.service.acquire(plan, { safetyGate: () => false }),
      error => error.apiCode === 'UNIVERSE_ACQUISITION_NOT_AUTHORIZED'
    );
    assert.equal(h.acquisitions.length, 0);
    assert.equal(h.queryOne('SELECT COUNT(*) AS count FROM universe_acquisition_plans').count, 0);
  } finally {
    h.database.close();
  }
});

test('acquisition is serialized, creates immutable evidence, verifies it, and is idempotent', async () => {
  const h = await harness({ upstreamRequests: 0, projectedBytes: 0 });
  try {
    const plan = await h.service.planAcquisition('cross-asset-etf-core-v1');
    const progress = [];
    const [first, duplicate] = await Promise.all([
      h.service.acquire(plan, {
        safetyGate: () => true,
        onProgress: event => progress.push(event)
      }),
      h.service.acquire(plan, { safetyGate: () => true })
    ]);
    assert.equal(first.state, 'completed');
    assert.equal(duplicate.state, 'completed');
    assert.equal(first.members.length, 16);
    assert.equal(first.snapshot.contract, 'UniverseSnapshot');
    assert.equal(first.snapshot.members.length, 15);
    assert.equal(first.snapshot.supportSeries[0].symbol, 'BIL');
    assert.equal(h.acquisitions.length, 16);
    assert.equal(h.maximumActive(), 1);
    assert.ok(progress.some(event => event.current?.symbol === 'SPY' && event.current.state === 'running'));
    assert.equal(progress.at(-1).state, 'completed');

    const verification = h.service.verifySnapshot(first.snapshot.id);
    assert.equal(verification.matches, true);
    assert.deepEqual(verification.counts, { verified: 16, failed: 0, total: 16 });
    assert.equal(h.service.listDefinitions().some(item => item.id === CROSS_ASSET_ETF_CORE_V1.id), true);
    assert.equal(h.service.listAcquisitions().length, 1);
    assert.equal(h.service.listSnapshots({ definitionId: CROSS_ASSET_ETF_CORE_V1.id }).length, 1);
  } finally {
    h.database.close();
  }
});

test('partial failure is visible and resume retries only failed members', async () => {
  const h = await harness({ upstreamRequests: 0, projectedBytes: 0, failureSymbols: ['EEM'] });
  try {
    const plan = await h.service.planAcquisition('cross-asset-etf-core-v1');
    const partial = await h.service.acquire(plan, { safetyGate: () => true });
    assert.equal(partial.state, 'partial');
    assert.equal(partial.progress.completed, 15);
    assert.equal(partial.progress.failed, 1);
    assert.equal(partial.snapshot, null);
    const failure = partial.members.find(item => item.symbol === 'EEM');
    assert.equal(failure.state, 'failed');
    assert.equal(failure.error.code, 'MOCK_PROVIDER_FAILURE');
    assert.equal(failure.attempts, 1);

    h.failing.delete('EEM');
    const resumed = await h.service.acquire(plan.id, { safetyGate: () => true });
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.snapshot.contract, 'UniverseSnapshot');
    assert.equal(resumed.members.find(item => item.symbol === 'EEM').attempts, 2);
    assert.equal(resumed.members.find(item => item.symbol === 'SPY').attempts, 1);
    assert.equal(h.acquisitions.length, 17);
  } finally {
    h.database.close();
  }
});

test('synthetic fallback is rejected without hiding the successful members', async () => {
  const h = await harness({ upstreamRequests: 0, projectedBytes: 0, syntheticSymbols: ['BIL'] });
  try {
    const plan = await h.service.planAcquisition('cross-asset-etf-core-v1');
    const result = await h.service.acquire(plan, { safetyGate: () => true });
    assert.equal(result.state, 'partial');
    const support = result.members.find(item => item.symbol === 'BIL');
    assert.equal(support.state, 'failed');
    assert.equal(support.error.code, 'UNIVERSE_SYNTHETIC_FALLBACK_FORBIDDEN');
    assert.equal(result.snapshot, null);
  } finally {
    h.database.close();
  }
});

test('verification uses the immutable revision identity and detects snapshot hash changes', async () => {
  const h = await harness({ upstreamRequests: 0, projectedBytes: 0 });
  try {
    const plan = await h.service.planAcquisition('cross-asset-etf-core-v1', { includeSupport: false });
    const result = await h.service.acquire(plan, { safetyGate: () => true });
    const spy = result.snapshot.members.find(item => item.symbol === 'SPY');
    assert.equal(h.service.verifySnapshot(result.snapshot.id).matches, true);

    h.runSQL('UPDATE market_data_snapshots SET canonical_hash = ? WHERE id = ?', [
      crypto.createHash('sha256').update('tampered').digest('hex'),
      spy.snapshotId
    ]);
    const verification = h.service.verifySnapshot(result.snapshot.id);
    assert.equal(verification.matches, false);
    assert.equal(verification.series.find(item => item.symbol === 'SPY').reason, 'immutable-snapshot-identity-mismatch');
  } finally {
    h.database.close();
  }
});
