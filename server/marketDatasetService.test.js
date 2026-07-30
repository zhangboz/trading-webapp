'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const initSqlJs = require('sql.js');
const { applyBacktestSchema } = require('./backtestSchema');
const { createBacktestService } = require('./backtestService');
const { createCsvMarketDataProvider } = require('./csvMarketDataProvider');
const { createDemoMarketDataProvider } = require('./demoMarketDataProvider');
const { createMarketDatasetService } = require('./marketDatasetService');
const { MarketDataProviderRegistry } = require('./marketDataProvider');
const { dailyCsvFixture, invalidCsvFixture, minuteCsvFixture } = require('./marketDataTestFixtures');

async function harness() {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`CREATE TABLE price_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, date TEXT NOT NULL,
    open REAL, high REAL, low REAL, close REAL, volume REAL, source TEXT DEFAULT 'fixture',
    UNIQUE(symbol, date, source)
  )`);
  applyBacktestSchema(database);
  const queryAll = (sql, params = []) => {
    const statement = database.prepare(sql);
    try {
      statement.bind(params);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally { statement.free(); }
  };
  const queryOne = (sql, params = []) => queryAll(sql, params)[0] || null;
  const runSQL = (sql, params = []) => database.run(sql, params);
  const write = work => {
    database.run('BEGIN IMMEDIATE');
    try { const result = work(); database.run('COMMIT'); return result; }
    catch (error) { database.run('ROLLBACK'); throw error; }
  };
  const now = () => new Date('2026-07-18T12:00:00.000Z');
  const backtestService = createBacktestService({ queryAll, queryOne, runSQL, write, loadMarketBars: () => [], now });
  const providerRegistry = new MarketDataProviderRegistry([
    createCsvMarketDataProvider({ now }), createDemoMarketDataProvider({ now })
  ]);
  const datasetService = createMarketDatasetService({ queryAll, queryOne, runSQL, write, providerRegistry, backtestService, now });
  return { database, queryAll, queryOne, runSQL, write, backtestService, datasetService };
}

function csvRequest(csvText, overrides = {}) {
  return {
    symbol: 'TEST', timeframe: '1d', startDate: '2025-01-06', endDate: '2025-01-10',
    timezone: 'America/New_York', session: 'us-equities-core', adjustmentStatus: 'raw',
    csvText, ...overrides
  };
}

test('valid daily and minute previews persist as immutable revisions and list with quality evidence', async () => {
  const h = await harness();
  try {
    const dailyPreview = await h.datasetService.previewDataset('csv-import', csvRequest(dailyCsvFixture()));
    assert.equal(dailyPreview.canPersist, true);
    assert.ok(dailyPreview.id.startsWith('dsp_'));
    const daily = h.datasetService.persistPreview(dailyPreview.id, { name: 'Daily CSV fixture' });
    assert.equal(daily.sourceBadge, 'CSV import');
    assert.equal(daily.currentSnapshot.hash.length, 64);
    assert.equal(daily.coverage.missingBars, 0);

    const minutePreview = await h.datasetService.previewDataset('csv-import', csvRequest(minuteCsvFixture(), {
      timeframe: '1m', startDate: '2025-03-10', endDate: '2025-03-10'
    }));
    assert.equal(minutePreview.quality.coverage.expectedBars, 390);
    const minute = h.datasetService.persistPreview(minutePreview.id, { name: 'Minute CSV fixture' });
    assert.equal(minute.availableRange.barCount, 390);
    assert.equal(minute.timeframe, '1m');

    const listed = h.datasetService.listDatasets();
    assert.equal(listed.length, 2);
    assert.equal(listed.every(item => item.currentSnapshot.id && item.datasetIdentity), true);
    const quality = h.datasetService.getQualityReport(minute.id);
    assert.equal(quality.report.valid, true);
    assert.equal(quality.report.coverage.incompleteSessionCount, 0);
    assert.equal(h.datasetService.listSnapshots(daily.id).length, 1);
  } finally { h.database.close(); }
});

test('refresh creates a new immutable revision and old snapshot verification uses its associated revision', async () => {
  const h = await harness();
  try {
    const firstPreview = await h.datasetService.previewDataset('csv-import', csvRequest(dailyCsvFixture()));
    const first = h.datasetService.persistPreview(firstPreview.id, { name: 'Mutable CSV source' });
    const oldSnapshot = first.currentSnapshot;
    const changedCsv = dailyCsvFixture().replace('103,104,101.75,102.75,1003', '103,110,101.75,109,1003');
    const secondPreview = await h.datasetService.previewDataset('csv-import', csvRequest(changedCsv));
    assert.equal(secondPreview.canPersist, true);
    const refreshed = h.datasetService.persistPreview(secondPreview.id, { datasetId: first.id });
    assert.equal(refreshed.revisionCount, 2);
    assert.notEqual(refreshed.currentSnapshot.hash, oldSnapshot.hash);
    const verification = h.datasetService.verifySnapshot(first.id, oldSnapshot.id);
    assert.equal(verification.matches, true);
    assert.equal(verification.counts.changed, 0);
    assert.equal(verification.comparedWithSameRevision, false);
    assert.equal(verification.comparedWithAssociatedRevision, true);
    assert.equal(verification.isCurrentRevision, false);
    assert.equal(verification.verifiedRevisionId, first.currentRevisionId);
    assert.equal(h.datasetService.listSnapshots(first.id).length, 2);
  } finally { h.database.close(); }
});

test('invalid data is rejected before persistence with structured diagnostics', async () => {
  const h = await harness();
  try {
    const preview = await h.datasetService.previewDataset('csv-import', csvRequest(invalidCsvFixture(), {
      timeframe: '1m', startDate: '2025-03-10', endDate: '2025-03-10'
    }));
    assert.equal(preview.canPersist, false);
    assert.equal(preview.id, null);
    assert.ok(preview.quality.errors.some(item => item.code === 'CONFLICTING_BAR_IDENTITY'));
    assert.equal(h.datasetService.listDatasets().length, 0);
  } finally { h.database.close(); }
});

test('empty cache coverage is rejected instead of creating a ready dataset', async () => {
  const h = await harness();
  try {
    h.datasetService.capabilities();
    const emptyProvider = {
      capability: () => ({
        contractVersion: 1,
        id: 'empty-fixture',
        adapterVersion: 1,
        kind: 'real-provider',
        label: 'Empty fixture',
        configured: true,
        requiresCredential: false,
        timeframes: ['1d'],
        adjustmentStatuses: ['provider-adjusted']
      }),
      ingest: async request => ({
        contract: 'MarketDataIngestion',
        version: 1,
        provider: {
          contract: 'MarketDataProvider',
          version: 1,
          id: 'empty-fixture',
          adapterVersion: 1,
          kind: 'real-provider',
          label: 'Empty fixture'
        },
        request,
        retrievedAt: '2026-07-18T12:00:00.000Z',
        datasetIdentity: 'empty-fixture-identity',
        rawPayloadHash: '0'.repeat(64),
        availableRange: { firstTimestamp: null, lastTimestamp: null, barCount: 0 },
        sessionAssumptions: {},
        adjustment: { status: request.adjustmentStatus, explicitlyDeclared: true },
        metadata: { cache: { mode: 'cache-only' } },
        parseIssues: [],
        bars: []
      })
    };
    const registry = new MarketDataProviderRegistry([emptyProvider]);
    const service = createMarketDatasetService({
      queryAll: h.queryAll,
      queryOne: h.queryOne,
      runSQL: h.runSQL,
      write: h.write,
      providerRegistry: registry,
      backtestService: h.backtestService,
      now: () => new Date('2026-07-18T12:00:00.000Z')
    });
    const preview = await service.previewDataset('empty-fixture', {
      symbol: 'TEST',
      timeframe: '1d',
      startDate: '2025-01-06',
      endDate: '2025-01-10',
      timezone: 'America/New_York',
      session: 'us-equities-core',
      adjustmentStatus: 'provider-adjusted',
      mode: 'cache-only'
    });
    assert.equal(preview.canPersist, false);
    assert.equal(preview.id, null);
    assert.ok(preview.quality.errors.some(item => item.code === 'EMPTY_DATASET'));
    assert.equal(service.listDatasets().length, 0);
  } finally { h.database.close(); }
});

test('legacy duplicated revision bars are removed only after their snapshot hash is verified', async () => {
  const h = await harness();
  try {
    const preview = await h.datasetService.previewDataset('csv-import', csvRequest(dailyCsvFixture()));
    const dataset = h.datasetService.persistPreview(preview.id, { name: 'Compaction fixture' });
    const snapshot = h.backtestService.getMarketDataSnapshot(dataset.currentSnapshot.id, { includeBars: true });
    for (const bar of snapshot.bars) {
      h.runSQL(`INSERT INTO market_dataset_bars (
        revision_id, timestamp, symbol, timeframe, open, high, low, close, volume, source, provenance_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        dataset.currentRevisionId,
        bar.timestamp,
        bar.symbol,
        bar.timeframe,
        bar.open,
        bar.high,
        bar.low,
        bar.close,
        bar.volume,
        bar.source,
        JSON.stringify(bar.provenance)
      ]);
    }
    const compacted = h.datasetService.compactLegacyRevisionBars();
    assert.equal(compacted.verifiedRevisions, 1);
    assert.equal(compacted.removedBars, snapshot.barCount);
    assert.equal(h.queryOne('SELECT COUNT(*) AS count FROM market_dataset_bars').count, 0);
    assert.equal(h.datasetService.getCurrentBars(dataset.id).length, snapshot.barCount);

    h.runSQL(`INSERT INTO market_dataset_bars (
      revision_id, timestamp, symbol, timeframe, open, high, low, close, volume, source, provenance_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      dataset.currentRevisionId,
      snapshot.bars[0].timestamp,
      snapshot.bars[0].symbol,
      snapshot.bars[0].timeframe,
      snapshot.bars[0].open,
      snapshot.bars[0].high,
      snapshot.bars[0].low,
      snapshot.bars[0].close + 1,
      snapshot.bars[0].volume,
      snapshot.bars[0].source,
      JSON.stringify(snapshot.bars[0].provenance)
    ]);
    assert.throws(
      () => h.datasetService.compactLegacyRevisionBars(),
      error => error.apiCode === 'DATASET_REVISION_COMPACTION_INTEGRITY_FAILED'
    );
    assert.equal(h.queryOne('SELECT COUNT(*) AS count FROM market_dataset_bars').count, 1);
  } finally { h.database.close(); }
});
