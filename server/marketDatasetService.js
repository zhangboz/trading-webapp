'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { ServiceError } = require('./backtestService');
const { compareSnapshotBars, createMarketDataSnapshot } = require('./marketDataSnapshot');
const { validateMarketDataQuality } = require('./marketDataQuality');

const DATASET_RECORD_VERSION = 1;
const PREVIEW_CONTRACT_VERSION = 1;
const BARS_ENCODING = 'deflate-raw+base64+json-v1';

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

function sourceBadge(providerKind) {
  if (providerKind === 'demo') return 'Demo';
  if (providerKind === 'csv') return 'CSV import';
  if (providerKind === 'real-provider' || providerKind === 'public-external') return 'Public external / real historical';
  return 'Legacy / unknown';
}

function encodeBars(bars) {
  return zlib.deflateRawSync(Buffer.from(JSON.stringify(bars), 'utf8'), { level: 9 }).toString('base64');
}

function decodeBars(row) {
  if (row.bars_encoding !== BARS_ENCODING) throw new ServiceError(500, 'DATASET_PREVIEW_ENCODING_UNSUPPORTED', `Unsupported preview encoding ${row.bars_encoding}`);
  try {
    const bars = JSON.parse(zlib.inflateRawSync(Buffer.from(row.compressed_bars_base64, 'base64')).toString('utf8'));
    if (!Array.isArray(bars)) throw new Error('decoded value is not an array');
    return bars;
  } catch (error) {
    throw new ServiceError(500, 'DATASET_PREVIEW_CORRUPTED', `Stored dataset preview could not be decoded: ${error.message}`);
  }
}

function serializeDataset(row, extras = {}) {
  if (!row) return null;
  const quality = parseJson(row.quality_report_json, null);
  return {
    contract: 'MarketDataset',
    version: Number(row.record_version),
    id: row.id,
    name: row.name,
    state: row.state,
    sourceBadge: sourceBadge(row.provider_kind),
    provider: {
      id: row.provider_id,
      adapterVersion: Number(row.provider_version),
      kind: row.provider_kind,
      label: row.provider_label
    },
    symbol: row.symbol,
    timeframe: row.timeframe,
    timezone: row.timezone,
    session: row.session,
    adjustmentStatus: row.adjustment_status,
    requestedRange: { startDate: row.requested_start_date, endDate: row.requested_end_date },
    availableRange: {
      firstTimestamp: row.available_start_timestamp || null,
      lastTimestamp: row.available_end_timestamp || null,
      barCount: Number(row.bar_count)
    },
    coverage: {
      expectedBars: Number(row.expected_bar_count),
      missingBars: Number(row.missing_bar_count),
      coverageRatio: quality?.coverage?.coverageRatio ?? null
    },
    retrievedAt: row.retrieved_at,
    datasetIdentity: row.dataset_identity,
    rawPayloadHash: row.raw_payload_hash,
    providerMetadata: parseJson(row.provider_metadata_json, {}),
    quality: quality ? {
      status: quality.status,
      valid: quality.valid,
      errorCount: quality.errors.length,
      warningCount: quality.warnings.length
    } : null,
    currentRevisionId: row.current_revision_id || null,
    currentSnapshot: row.current_snapshot_id ? {
      id: row.current_snapshot_id,
      hash: extras.currentSnapshotHash || null
    } : null,
    timestamps: { createdAt: row.created_at, updatedAt: row.updated_at },
    ...(extras.revisionCount == null ? {} : { revisionCount: Number(extras.revisionCount) }),
    ...(extras.revisions ? { revisions: extras.revisions } : {})
  };
}

function serializeRevision(row) {
  if (!row) return null;
  const quality = parseJson(row.quality_report_json, null);
  return {
    contract: 'MarketDatasetRevision',
    version: 1,
    id: row.id,
    datasetId: row.dataset_id,
    revision: Number(row.revision_number),
    provider: { id: row.provider_id, adapterVersion: Number(row.provider_version) },
    datasetIdentity: row.dataset_identity,
    rawPayloadHash: row.raw_payload_hash,
    requestedRange: { startDate: row.requested_start_date, endDate: row.requested_end_date },
    availableRange: { firstTimestamp: row.available_start_timestamp || null, lastTimestamp: row.available_end_timestamp || null, barCount: Number(row.bar_count) },
    retrievedAt: row.retrieved_at,
    providerMetadata: parseJson(row.provider_metadata_json, {}),
    quality: quality ? { status: quality.status, valid: quality.valid, errors: quality.errors.length, warnings: quality.warnings.length } : null,
    snapshot: { id: row.snapshot_id, hash: row.snapshot_hash },
    createdAt: row.created_at
  };
}

function createMarketDatasetService({ queryAll, queryOne, runSQL, write, providerRegistry, backtestService, now = () => new Date() }) {
  function datasetRow(id) {
    const row = queryOne('SELECT * FROM market_datasets WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'MARKET_DATASET_NOT_FOUND', `Dataset ${id} was not found`);
    return row;
  }

  function revisionRows(id) {
    return queryAll('SELECT * FROM market_dataset_revisions WHERE dataset_id = ? ORDER BY revision_number DESC', [id]);
  }

  function getDataset(id, { includeRevisions = false } = {}) {
    const row = datasetRow(id);
    const revisions = revisionRows(id);
    const current = revisions.find(item => item.id === row.current_revision_id) || null;
    return serializeDataset(row, {
      currentSnapshotHash: current?.snapshot_hash || null,
      revisionCount: revisions.length,
      ...(includeRevisions ? { revisions: revisions.map(serializeRevision) } : {})
    });
  }

  function listDatasets({ limit = 100, providerKind = null, symbol = null, timeframe = null } = {}) {
    const normalizedLimit = Math.min(200, Math.max(1, Number(limit) || 100));
    const clauses = [];
    const params = [];
    if (providerKind) { clauses.push('provider_kind = ?'); params.push(String(providerKind)); }
    if (symbol) { clauses.push('symbol = ?'); params.push(String(symbol).toUpperCase()); }
    if (timeframe) { clauses.push('timeframe = ?'); params.push(String(timeframe).toLowerCase()); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return queryAll(`SELECT * FROM market_datasets ${where} ORDER BY updated_at DESC, id ASC LIMIT ?`, [...params, normalizedLimit]).map(row => {
      const revision = queryOne('SELECT snapshot_hash FROM market_dataset_revisions WHERE id = ?', [row.current_revision_id]);
      const count = queryOne('SELECT COUNT(*) AS count FROM market_dataset_revisions WHERE dataset_id = ?', [row.id]);
      return serializeDataset(row, { currentSnapshotHash: revision?.snapshot_hash || null, revisionCount: Number(count?.count || 0) });
    });
  }

  function getCurrentBars(id) {
    const row = datasetRow(id);
    if (!row.current_revision_id) throw new ServiceError(409, 'DATASET_HAS_NO_CURRENT_REVISION', `Dataset ${id} does not have a current revision`);
    return getRevisionBars(row.current_revision_id);
  }

  function getRevisionBars(revisionId) {
    const rows = queryAll('SELECT * FROM market_dataset_bars WHERE revision_id = ? ORDER BY timestamp ASC', [revisionId]);
    if (!rows.length) {
      const revision = queryOne('SELECT snapshot_id FROM market_dataset_revisions WHERE id = ?', [revisionId]);
      if (!revision) throw new ServiceError(404, 'DATASET_REVISION_NOT_FOUND', `Dataset revision ${revisionId} was not found`);
      return backtestService.getMarketDataSnapshot(revision.snapshot_id, { includeBars: true }).bars;
    }
    return rows.map(item => ({
      contract: 'MarketBar', version: 1, symbol: item.symbol, timestamp: item.timestamp,
      timeframe: item.timeframe, open: Number(item.open), high: Number(item.high), low: Number(item.low),
      close: Number(item.close), volume: Number(item.volume), source: item.source,
      provenance: parseJson(item.provenance_json, {})
    }));
  }

  async function previewDataset(providerId, input) {
    const ingestion = await providerRegistry.ingest(providerId, input);
    const quality = validateMarketDataQuality({ ...ingestion.request, bars: ingestion.bars, parseIssues: ingestion.parseIssues });
    const previewId = quality.valid ? `dsp_${shortHash(`${providerId}|${ingestion.datasetIdentity}|${ingestion.rawPayloadHash}`)}` : null;
    const ingestionWithoutBars = { ...ingestion };
    delete ingestionWithoutBars.bars;
    if (previewId) {
      const createdAt = now().toISOString();
      const compressed = encodeBars(ingestion.bars);
      write(() => runSQL(`
        INSERT OR REPLACE INTO market_data_ingestion_previews (
          id, contract_version, provider_id, request_json, ingestion_json,
          quality_report_json, bars_encoding, compressed_bars_base64, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [previewId, PREVIEW_CONTRACT_VERSION, providerId, JSON.stringify(ingestion.request), JSON.stringify(ingestionWithoutBars), JSON.stringify(quality), BARS_ENCODING, compressed, createdAt]));
    }
    return {
      contract: 'MarketDatasetPreview',
      version: PREVIEW_CONTRACT_VERSION,
      id: previewId,
      canPersist: quality.valid,
      provider: ingestion.provider,
      sourceBadge: sourceBadge(ingestion.provider.kind),
      request: ingestion.request,
      retrievedAt: ingestion.retrievedAt,
      datasetIdentity: ingestion.datasetIdentity,
      rawPayloadHash: ingestion.rawPayloadHash,
      availableRange: ingestion.availableRange,
      sessionAssumptions: ingestion.sessionAssumptions,
      adjustment: ingestion.adjustment,
      metadata: ingestion.metadata,
      quality,
      sampleBars: [...ingestion.bars.slice(0, 3), ...(ingestion.bars.length > 6 ? ingestion.bars.slice(-3) : ingestion.bars.slice(3))]
    };
  }

  function persistPreview(previewId, { name = null, datasetId = null } = {}) {
    const preview = queryOne('SELECT * FROM market_data_ingestion_previews WHERE id = ?', [previewId]);
    if (!preview) throw new ServiceError(404, 'DATASET_PREVIEW_NOT_FOUND', `Dataset preview ${previewId} was not found`);
    const ingestion = parseJson(preview.ingestion_json, null);
    const quality = parseJson(preview.quality_report_json, null);
    if (!ingestion || !quality?.valid) throw new ServiceError(409, 'DATASET_PREVIEW_NOT_PERSISTABLE', 'Only a valid dataset preview may be persisted');
    const bars = decodeBars(preview);
    const requestedName = String(name || '').trim();
    if (requestedName && (requestedName.length < 2 || requestedName.length > 80)) throw new ServiceError(400, 'INVALID_DATASET_NAME', 'Dataset name must contain 2-80 characters');

    let existingDataset = null;
    if (datasetId) existingDataset = datasetRow(datasetId);
    else existingDataset = queryOne('SELECT * FROM market_datasets WHERE provider_id = ? AND dataset_identity = ?', [ingestion.provider.id, ingestion.datasetIdentity]);
    if (existingDataset && !datasetId) return getDataset(existingDataset.id, { includeRevisions: true });
    if (existingDataset && (existingDataset.symbol !== ingestion.request.symbol || existingDataset.timeframe !== ingestion.request.timeframe)) {
      throw new ServiceError(409, 'DATASET_REFRESH_IDENTITY_MISMATCH', 'A refresh cannot change the dataset symbol or timeframe');
    }
    if (existingDataset && existingDataset.provider_id !== ingestion.provider.id) {
      throw new ServiceError(409, 'DATASET_REFRESH_PROVIDER_MISMATCH', 'A refresh must use the dataset provider adapter');
    }
    const id = existingDataset?.id || `ds_${shortHash(`${ingestion.provider.id}|${ingestion.datasetIdentity}`)}`;
    const duplicateRevision = queryOne('SELECT * FROM market_dataset_revisions WHERE dataset_id = ? AND dataset_identity = ?', [id, ingestion.datasetIdentity]);
    if (duplicateRevision) return getDataset(id, { includeRevisions: true });
    const revisionNumber = Number(queryOne('SELECT COALESCE(MAX(revision_number), 0) AS value FROM market_dataset_revisions WHERE dataset_id = ?', [id])?.value || 0) + 1;
    const revisionId = `dsrev_${shortHash(`${id}|${revisionNumber}|${ingestion.datasetIdentity}`)}`;
    const snapshot = backtestService.persistMarketDataSnapshot(bars, { symbol: ingestion.request.symbol, timeframe: ingestion.request.timeframe });
    const createdAt = now().toISOString();
    const datasetName = requestedName || existingDataset?.name || `${ingestion.request.symbol} ${ingestion.request.timeframe} · ${sourceBadge(ingestion.provider.kind)}`;
    write(() => {
      if (!existingDataset) {
        runSQL(`INSERT INTO market_datasets (
          id, record_version, name, state, provider_id, provider_version, provider_kind,
          provider_label, symbol, timeframe, timezone, session, adjustment_status,
          requested_start_date, requested_end_date, available_start_timestamp,
          available_end_timestamp, bar_count, expected_bar_count, missing_bar_count,
          retrieved_at, dataset_identity, raw_payload_hash, provider_metadata_json,
          quality_report_json, current_revision_id, current_snapshot_id, created_at, updated_at
        ) VALUES (?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` , [
          id, DATASET_RECORD_VERSION, datasetName, ingestion.provider.id, ingestion.provider.adapterVersion,
          ingestion.provider.kind, ingestion.provider.label, ingestion.request.symbol, ingestion.request.timeframe,
          ingestion.request.timezone, ingestion.request.session, ingestion.request.adjustmentStatus,
          ingestion.request.startDate, ingestion.request.endDate, ingestion.availableRange.firstTimestamp,
          ingestion.availableRange.lastTimestamp, ingestion.availableRange.barCount, quality.coverage.expectedBars,
          quality.coverage.missingBars, ingestion.retrievedAt, ingestion.datasetIdentity, ingestion.rawPayloadHash,
          JSON.stringify(ingestion.metadata || {}), JSON.stringify(quality), revisionId, snapshot.id, createdAt, createdAt
        ]);
      }
      runSQL(`INSERT INTO market_dataset_revisions (
        id, dataset_id, revision_number, provider_id, provider_version, dataset_identity,
        raw_payload_hash, requested_start_date, requested_end_date, available_start_timestamp,
        available_end_timestamp, bar_count, retrieved_at, provider_metadata_json,
        quality_report_json, snapshot_id, snapshot_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` , [
        revisionId, id, revisionNumber, ingestion.provider.id, ingestion.provider.adapterVersion,
        ingestion.datasetIdentity, ingestion.rawPayloadHash, ingestion.request.startDate, ingestion.request.endDate,
        ingestion.availableRange.firstTimestamp, ingestion.availableRange.lastTimestamp, ingestion.availableRange.barCount,
        ingestion.retrievedAt, JSON.stringify(ingestion.metadata || {}), JSON.stringify(quality), snapshot.id, snapshot.hash, createdAt
      ]);
      runSQL(`UPDATE market_datasets SET
        name = ?, provider_version = ?, provider_kind = ?, provider_label = ?, timezone = ?, session = ?,
        adjustment_status = ?, requested_start_date = ?, requested_end_date = ?,
        available_start_timestamp = ?, available_end_timestamp = ?, bar_count = ?,
        expected_bar_count = ?, missing_bar_count = ?, retrieved_at = ?, dataset_identity = ?,
        raw_payload_hash = ?, provider_metadata_json = ?, quality_report_json = ?,
        current_revision_id = ?, current_snapshot_id = ?, updated_at = ? WHERE id = ?`, [
        datasetName, ingestion.provider.adapterVersion, ingestion.provider.kind, ingestion.provider.label,
        ingestion.request.timezone, ingestion.request.session, ingestion.request.adjustmentStatus,
        ingestion.request.startDate, ingestion.request.endDate, ingestion.availableRange.firstTimestamp,
        ingestion.availableRange.lastTimestamp, ingestion.availableRange.barCount, quality.coverage.expectedBars,
        quality.coverage.missingBars, ingestion.retrievedAt, ingestion.datasetIdentity, ingestion.rawPayloadHash,
        JSON.stringify(ingestion.metadata || {}), JSON.stringify(quality), revisionId, snapshot.id, createdAt, id
      ]);
      runSQL(`UPDATE market_data_snapshots SET
        origin_dataset_id = COALESCE(origin_dataset_id, ?), provider_id = COALESCE(provider_id, ?),
        provider_kind = COALESCE(provider_kind, ?), adjustment_status = COALESCE(adjustment_status, ?),
        dataset_identity = COALESCE(dataset_identity, ?), retrieved_at = COALESCE(retrieved_at, ?),
        quality_report_json = COALESCE(quality_report_json, ?),
        provider_metadata_json = COALESCE(provider_metadata_json, ?)
        WHERE id = ?`, [id, ingestion.provider.id, ingestion.provider.kind, ingestion.request.adjustmentStatus,
        ingestion.datasetIdentity, ingestion.retrievedAt, JSON.stringify(quality), JSON.stringify(ingestion.metadata || {}), snapshot.id]);
    });
    return getDataset(id, { includeRevisions: true });
  }

  function getQualityReport(id, { revisionId = null } = {}) {
    const row = datasetRow(id);
    const target = revisionId
      ? queryOne('SELECT * FROM market_dataset_revisions WHERE dataset_id = ? AND id = ?', [id, revisionId])
      : queryOne('SELECT * FROM market_dataset_revisions WHERE dataset_id = ? AND id = ?', [id, row.current_revision_id]);
    if (!target) throw new ServiceError(404, 'DATASET_REVISION_NOT_FOUND', `Dataset revision ${revisionId || row.current_revision_id} was not found`);
    return {
      contract: 'MarketDatasetQualityResponse', version: 1, datasetId: id,
      revision: serializeRevision(target), report: parseJson(target.quality_report_json, null)
    };
  }

  function listSnapshots(id) {
    datasetRow(id);
    return revisionRows(id).map(serializeRevision);
  }

  function createSnapshot(id) {
    const row = datasetRow(id);
    const bars = getCurrentBars(id);
    const snapshot = backtestService.persistMarketDataSnapshot(bars, { symbol: row.symbol, timeframe: row.timeframe });
    return { dataset: getDataset(id), snapshot };
  }

  function verifySnapshot(id, snapshotId = null) {
    const row = datasetRow(id);
    const targetId = snapshotId || row.current_snapshot_id;
    const revision = queryOne('SELECT * FROM market_dataset_revisions WHERE dataset_id = ? AND snapshot_id = ?', [id, targetId]);
    if (!revision) throw new ServiceError(404, 'DATASET_SNAPSHOT_NOT_FOUND', `Snapshot ${targetId} is not associated with dataset ${id}`);
    const snapshot = backtestService.getMarketDataSnapshot(targetId, { includeBars: true });
    const revisionBars = getRevisionBars(revision.id);
    return {
      contract: 'MarketDatasetSnapshotVerification', version: 1, datasetId: id,
      snapshot: backtestService.getMarketDataSnapshot(targetId),
      verifiedRevisionId: revision.id,
      currentRevisionId: row.current_revision_id,
      comparedWithSameRevision: row.current_revision_id === revision.id,
      comparedWithAssociatedRevision: true,
      isCurrentRevision: row.current_revision_id === revision.id,
      ...compareSnapshotBars(snapshot.bars, revisionBars, { symbol: row.symbol, timeframe: row.timeframe, createdAt: now().toISOString() })
    };
  }

  function compactLegacyRevisionBars() {
    const revisions = queryAll(`
      SELECT r.id, r.snapshot_id, r.snapshot_hash, COUNT(b.timestamp) AS duplicated_bar_count
      FROM market_dataset_revisions r
      JOIN market_dataset_bars b ON b.revision_id = r.id
      GROUP BY r.id, r.snapshot_id, r.snapshot_hash
      ORDER BY r.created_at ASC, r.id ASC
    `);
    let removedBars = 0;
    for (const revision of revisions) {
      const duplicateRows = queryAll(
        'SELECT * FROM market_dataset_bars WHERE revision_id = ? ORDER BY timestamp ASC',
        [revision.id]
      );
      const bars = duplicateRows.map(item => ({
        contract: 'MarketBar',
        version: 1,
        symbol: item.symbol,
        timestamp: item.timestamp,
        timeframe: item.timeframe,
        open: Number(item.open),
        high: Number(item.high),
        low: Number(item.low),
        close: Number(item.close),
        volume: Number(item.volume),
        source: item.source,
        provenance: parseJson(item.provenance_json, {})
      }));
      const recreated = createMarketDataSnapshot(bars, { createdAt: '1970-01-01T00:00:00.000Z' });
      const stored = backtestService.getMarketDataSnapshot(revision.snapshot_id);
      if (recreated.hash !== revision.snapshot_hash || stored.hash !== revision.snapshot_hash) {
        throw new ServiceError(
          500,
          'DATASET_REVISION_COMPACTION_INTEGRITY_FAILED',
          `Dataset revision ${revision.id} duplicate bars do not match its immutable snapshot`,
          {
            revisionId: revision.id,
            snapshotId: revision.snapshot_id,
            expectedHash: revision.snapshot_hash,
            recreatedHash: recreated.hash,
            storedHash: stored.hash
          }
        );
      }
      write(() => runSQL('DELETE FROM market_dataset_bars WHERE revision_id = ?', [revision.id]));
      removedBars += duplicateRows.length;
    }
    return {
      contract: 'MarketDatasetStorageCompaction',
      version: 1,
      verifiedRevisions: revisions.length,
      removedBars
    };
  }

  function datasetForSnapshot(snapshotId) {
    const row = queryOne(`SELECT d.* FROM market_datasets d
      JOIN market_dataset_revisions r ON r.dataset_id = d.id
      WHERE r.snapshot_id = ? ORDER BY r.created_at ASC LIMIT 1`, [snapshotId]);
    return row ? serializeDataset(row) : null;
  }

  async function ensureDefaultDemoDataset({ startDate, endDate }) {
    const existing = queryOne("SELECT id FROM market_datasets WHERE provider_id = 'deterministic-demo' AND symbol = 'AAPL' AND timeframe = '1d' ORDER BY created_at ASC LIMIT 1");
    if (existing) return getDataset(existing.id);
    const preview = await previewDataset('deterministic-demo', {
      symbol: 'AAPL', timeframe: '1d', startDate, endDate,
      timezone: 'America/New_York', session: 'us-equities-core', adjustmentStatus: 'demo'
    });
    if (!preview.canPersist) throw new ServiceError(500, 'DEFAULT_DEMO_DATASET_INVALID', 'The deterministic demo provider failed its own quality validation', preview.quality.errors);
    return persistPreview(preview.id, { name: 'AAPL deterministic demo · not real market data' });
  }

  async function previewRefresh(id, input = {}) {
    const current = getDataset(id);
    const preview = await previewDataset(current.provider.id, {
      ...input,
      symbol: current.symbol,
      timeframe: current.timeframe,
      timezone: current.timezone,
      session: current.session,
      adjustmentStatus: input.adjustmentStatus || current.adjustmentStatus
    });
    return { preview, refreshOf: current.id };
  }

  function refreshDataset(id, previewId, { name = null } = {}) {
    return persistPreview(previewId, { datasetId: id, name });
  }

  async function syncTiingoDataset(input = {}) {
    const adjustmentStatus = String(input.adjustmentStatus || 'provider-adjusted').trim().toLowerCase();
    const symbol = String(input.symbol || '').trim().toUpperCase();
    const existing = queryOne(`SELECT * FROM market_datasets
      WHERE provider_id = 'tiingo-eod' AND symbol = ? AND timeframe = '1d' AND adjustment_status = ?
      ORDER BY created_at ASC LIMIT 1`, [symbol, adjustmentStatus]);
    const previous = existing ? getDataset(existing.id, { includeRevisions: true }) : null;
    const preview = await previewDataset('tiingo-eod', {
      ...input,
      symbol,
      timeframe: '1d',
      timezone: 'America/New_York',
      session: 'us-equities-core',
      adjustmentStatus
    });
    if (!preview.canPersist) return { preview, dataset: null, previous };
    const dataset = persistPreview(preview.id, {
      datasetId: existing?.id || null,
      name: input.name || existing?.name || `${symbol} Tiingo ${adjustmentStatus}`
    });
    return {
      preview,
      dataset,
      previous,
      revisionEvidence: {
        previousRevisionId: previous?.currentRevisionId || null,
        previousSnapshotId: previous?.currentSnapshot?.id || null,
        currentRevisionId: dataset.currentRevisionId,
        currentSnapshotId: dataset.currentSnapshot?.id || null,
        contentChanged: Boolean(previous && previous.currentSnapshot?.id !== dataset.currentSnapshot?.id),
        cacheChanges: preview.metadata?.cache?.changeEvidence || null
      }
    };
  }

  return {
    capabilities: () => providerRegistry.capabilities(),
    compactLegacyRevisionBars,
    createSnapshot,
    datasetForSnapshot,
    ensureDefaultDemoDataset,
    getCurrentBars,
    getDataset,
    getQualityReport,
    listDatasets,
    listSnapshots,
    persistPreview,
    previewDataset,
    previewRefresh,
    refreshDataset,
    syncTiingoDataset,
    verifySnapshot
  };
}

module.exports = {
  BARS_ENCODING,
  DATASET_RECORD_VERSION,
  PREVIEW_CONTRACT_VERSION,
  createMarketDatasetService,
  serializeDataset,
  serializeRevision
};
