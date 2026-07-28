'use strict';

const {
  PROVIDER_CONTRACT_VERSION,
  canonicalHash,
  createIngestionResult,
  createProviderBar
} = require('./marketDataProvider');
const {
  CACHE_MODES,
  TIINGO_CACHE_ADAPTER_VERSION,
  TIINGO_EOD_BASE_URL,
  TIINGO_PROVIDER_ID
} = require('./tiingoCacheService');

const TIINGO_ADAPTER_VERSION = TIINGO_CACHE_ADAPTER_VERSION;

function createTiingoMarketDataProvider({ cacheService }) {
  if (!cacheService || typeof cacheService.acquire !== 'function') {
    throw new TypeError('Tiingo provider requires the durable cache service');
  }

  const capability = () => {
    const credentialConfigured = cacheService.credentialConfigured();
    const cacheAvailable = cacheService.hasCachedData();
    return {
      contract: 'MarketDataProviderCapability',
      contractVersion: PROVIDER_CONTRACT_VERSION,
      id: TIINGO_PROVIDER_ID,
      adapterVersion: TIINGO_ADAPTER_VERSION,
      kind: 'real-provider',
      label: 'Tiingo end-of-day via durable local cache',
      configured: credentialConfigured || cacheAvailable,
      credentialConfigured,
      cacheAvailable,
      requiresCredential: true,
      environmentVariable: 'TIINGO_API_KEY',
      timeframes: ['1d'],
      adjustmentStatuses: ['raw', 'provider-adjusted'],
      cacheModes: CACHE_MODES,
      defaultCacheMode: 'cache-first',
      endpoint: 'official Tiingo end-of-day historical prices API',
      semantics: [
        'Every network request passes through the durable cache, serialized budget controller, and sanitized request ledger.',
        'Cache-first is the default; fully covered and contained requests make zero network calls.',
        'Raw and provider-adjusted datasets are derived from the same cached Tiingo response fields.',
        'Provider-adjusted mode maps Tiingo adjOpen/adjHigh/adjLow/adjClose/adjVolume without recomputing corporate actions.',
        'Backtests and experiments consume immutable local snapshots and never invoke this provider.',
        'The current incomplete US trading day is excluded from daily acquisitions.',
        'The API key is used only in the outbound Authorization header and is never returned, persisted, or logged.'
      ]
    };
  };

  async function ingest(request, rawInput = {}) {
    const acquisition = await cacheService.acquire({
      ...request,
      cacheMode: rawInput.cacheMode || rawInput.mode || 'cache-first',
      tailSessions: rawInput.tailSessions
    });
    const adjusted = request.adjustmentStatus === 'provider-adjusted';
    const fields = adjusted
      ? { open: 'adjOpen', high: 'adjHigh', low: 'adjLow', close: 'adjClose', volume: 'adjVolume' }
      : { open: 'open', high: 'high', low: 'low', close: 'close', volume: 'volume' };
    const selectedContent = acquisition.rows.map(row => ({
      sessionDate: row.sessionDate,
      open: row[fields.open], high: row[fields.high], low: row[fields.low], close: row[fields.close], volume: row[fields.volume],
      splitFactor: row.splitFactor, dividendCash: row.divCash
    }));
    const rawPayloadHash = canonicalHash(selectedContent);
    const datasetIdentity = `tiingo-cache-v${TIINGO_ADAPTER_VERSION}:${request.symbol}:${acquisition.request.startDate}:${acquisition.request.endDate}:${request.adjustmentStatus}:${rawPayloadHash.slice(0, 24)}`;
    const retrievedAt = acquisition.cache.acquisitions.at(-1)?.retrievedAt
      || acquisition.rows.map(row => row.retrievedAt).sort().at(-1)
      || new Date(0).toISOString();
    const bars = acquisition.rows.map(row => createProviderBar({
      symbol: request.symbol,
      timestamp: `${row.sessionDate}T00:00:00.000Z`,
      timeframe: '1d',
      open: row[fields.open],
      high: row[fields.high],
      low: row[fields.low],
      close: row[fields.close],
      volume: row[fields.volume],
      source: 'TIINGO',
      provenance: {
        provider: TIINGO_PROVIDER_ID,
        providerVersion: TIINGO_ADAPTER_VERSION,
        providerKind: 'real-provider',
        datasetIdentity,
        contentHash: rawPayloadHash,
        retrievedAt: row.retrievedAt,
        requestedRange: { startDate: acquisition.request.startDate, endDate: acquisition.request.endDate },
        timezone: request.timezone,
        session: request.session,
        adjustmentStatus: request.adjustmentStatus,
        adjustmentFields: fields,
        cache: {
          mode: acquisition.cache.mode,
          status: acquisition.cache.status,
          acquisitionId: row.acquisitionId,
          responseHash: row.responseHash,
          rowHash: row.rowHash
        },
        corporateActionEvidence: { splitFactor: row.splitFactor, dividendCash: row.divCash }
      }
    }));
    const changeEvidence = acquisition.cache.acquisitions.reduce((totals, item) => ({
      added: totals.added + Number(item.changes.added || 0),
      changed: totals.changed + Number(item.changes.changed || 0),
      unchanged: totals.unchanged + Number(item.changes.unchanged || 0),
      removed: totals.removed + Number(item.changes.removed || 0)
    }), { added: 0, changed: 0, unchanged: 0, removed: 0 });
    return createIngestionResult({
      provider: { id: TIINGO_PROVIDER_ID, adapterVersion: TIINGO_ADAPTER_VERSION, kind: 'real-provider', label: 'Tiingo end-of-day via durable local cache' },
      request: { ...request, startDate: acquisition.request.startDate, endDate: acquisition.request.endDate },
      bars,
      retrievedAt,
      datasetIdentity,
      rawPayloadHash,
      metadata: {
        officialEndpoint: `${TIINGO_EOD_BASE_URL}/<ticker>/prices`,
        responseRows: bars.length,
        mappedFields: fields,
        adjustmentMethod: adjusted ? 'provider-supplied Tiingo adjusted fields' : 'none; raw Tiingo fields',
        rawAndAdjustedFieldsRetainedInLocalCache: true,
        cache: {
          mode: acquisition.cache.mode,
          status: acquisition.cache.status,
          upstreamRequestCount: acquisition.cache.upstreamRequestCount,
          networkIntervals: acquisition.cache.networkIntervals,
          successfullyRequestedCoverage: acquisition.cache.coverageIntervals,
          acquisitionIds: acquisition.cache.acquisitions.map(item => item.id),
          responseBytes: acquisition.cache.acquisitions.reduce((sum, item) => sum + Number(item.responseBytes || 0), 0),
          changeEvidence
        }
      },
      parseIssues: []
    });
  }

  return { capability, ingest };
}

module.exports = {
  TIINGO_ADAPTER_VERSION,
  TIINGO_EOD_BASE_URL,
  TIINGO_PROVIDER_ID,
  createTiingoMarketDataProvider
};
