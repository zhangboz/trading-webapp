'use strict';

const {
  PROVIDER_CONTRACT_VERSION,
  canonicalHash,
  createIngestionResult,
  createProviderBar
} = require('./marketDataProvider');

const TIINGO_PROVIDER_ID = 'tiingo-eod';
const TIINGO_ADAPTER_VERSION = 1;
const TIINGO_EOD_BASE_URL = 'https://api.tiingo.com/tiingo/daily';

function createTiingoMarketDataProvider({ fetchImpl, apiKey = null, now = () => new Date() }) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Tiingo provider requires a fetch implementation');
  const configured = () => Boolean(typeof apiKey === 'function' ? apiKey() : apiKey);
  const capability = () => ({
    contract: 'MarketDataProviderCapability',
    contractVersion: PROVIDER_CONTRACT_VERSION,
    id: TIINGO_PROVIDER_ID,
    adapterVersion: TIINGO_ADAPTER_VERSION,
    kind: 'real-provider',
    label: 'Tiingo end-of-day',
    configured: configured(),
    requiresCredential: true,
    environmentVariable: 'TIINGO_API_KEY',
    timeframes: ['1d'],
    adjustmentStatuses: ['raw', 'provider-adjusted'],
    endpoint: 'official Tiingo end-of-day historical prices API',
    semantics: [
      'Raw mode maps Tiingo open/high/low/close/volume fields without modification.',
      'Provider-adjusted mode maps Tiingo adjOpen/adjHigh/adjLow/adjClose/adjVolume fields and labels them provider-adjusted.',
      'The adapter never computes corporate-action adjustments and never persists, returns, or logs the API key.',
      'This adapter is daily only; minute data must not be inferred from EOD responses.'
    ]
  });

  async function ingest(request) {
    const secret = typeof apiKey === 'function' ? apiKey() : apiKey;
    if (!secret) {
      const error = new Error('Tiingo is unavailable because TIINGO_API_KEY is not configured');
      error.status = 503;
      error.apiCode = 'MARKET_DATA_PROVIDER_NOT_CONFIGURED';
      throw error;
    }
    const query = new URLSearchParams({ startDate: request.startDate, endDate: request.endDate });
    const url = `${TIINGO_EOD_BASE_URL}/${encodeURIComponent(request.symbol)}/prices?${query}`;
    const response = await fetchImpl(url, { headers: { Authorization: `Token ${secret}`, Accept: 'application/json' } });
    if (!response.ok) {
      const error = new Error(`Tiingo historical prices request failed with HTTP ${response.status}`);
      error.status = response.status === 429 ? 429 : 502;
      error.apiCode = response.status === 429 ? 'MARKET_DATA_PROVIDER_RATE_LIMITED' : 'MARKET_DATA_PROVIDER_REQUEST_FAILED';
      error.details = { provider: TIINGO_PROVIDER_ID, upstreamStatus: response.status };
      throw error;
    }
    const rawBody = await response.text();
    let rows;
    try { rows = JSON.parse(rawBody); } catch {
      const error = new Error('Tiingo returned invalid JSON');
      error.status = 502;
      error.apiCode = 'INVALID_PROVIDER_RESPONSE';
      throw error;
    }
    if (!Array.isArray(rows)) {
      const error = new Error('Tiingo returned a non-array historical response');
      error.status = 502;
      error.apiCode = 'INVALID_PROVIDER_RESPONSE';
      throw error;
    }
    const retrievedAt = now().toISOString();
    const rawPayloadHash = canonicalHash(rawBody);
    const datasetIdentity = `tiingo-eod-v${TIINGO_ADAPTER_VERSION}:${request.symbol}:${request.startDate}:${request.endDate}:${request.adjustmentStatus}:${rawPayloadHash.slice(0, 24)}`;
    const adjusted = request.adjustmentStatus === 'provider-adjusted';
    const fields = adjusted
      ? { open: 'adjOpen', high: 'adjHigh', low: 'adjLow', close: 'adjClose', volume: 'adjVolume' }
      : { open: 'open', high: 'high', low: 'low', close: 'close', volume: 'volume' };
    const parseIssues = [];
    const bars = [];
    rows.forEach((row, index) => {
      const rowNumber = index + 1;
      const sessionDate = String(row?.date || '').slice(0, 10);
      const values = Object.fromEntries(Object.entries(fields).map(([target, source]) => [target, Number(row?.[source])]));
      const invalid = Object.entries(values).filter(([, value]) => !Number.isFinite(value)).map(([field]) => field);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate) || invalid.length) {
        parseIssues.push({ severity: 'error', code: 'TIINGO_INVALID_RESPONSE_ROW', message: 'Tiingo response row is missing a valid date or requested OHLCV fields.', evidence: { row: rowNumber, invalidFields: invalid, date: row?.date ?? null, adjustmentStatus: request.adjustmentStatus } });
        return;
      }
      bars.push(createProviderBar({
        symbol: request.symbol,
        timestamp: `${sessionDate}T00:00:00.000Z`,
        timeframe: '1d',
        ...values,
        source: 'TIINGO',
        provenance: {
          provider: TIINGO_PROVIDER_ID,
          providerVersion: TIINGO_ADAPTER_VERSION,
          providerKind: 'real-provider',
          datasetIdentity,
          rawPayloadHash,
          retrievedAt,
          requestedRange: { startDate: request.startDate, endDate: request.endDate },
          timezone: request.timezone,
          session: request.session,
          adjustmentStatus: request.adjustmentStatus,
          adjustmentFields: fields,
          corporateActionEvidence: {
            splitFactor: Number.isFinite(Number(row.splitFactor)) ? Number(row.splitFactor) : null,
            dividendCash: Number.isFinite(Number(row.divCash)) ? Number(row.divCash) : null
          }
        }
      }));
    });
    return createIngestionResult({
      provider: { id: TIINGO_PROVIDER_ID, adapterVersion: TIINGO_ADAPTER_VERSION, kind: 'real-provider', label: 'Tiingo end-of-day' },
      request,
      bars,
      retrievedAt,
      datasetIdentity,
      rawPayloadHash,
      metadata: {
        officialEndpoint: `${TIINGO_EOD_BASE_URL}/<ticker>/prices`,
        responseRows: rows.length,
        mappedFields: fields,
        adjustmentMethod: adjusted ? 'provider-supplied Tiingo adjusted fields' : 'none; raw Tiingo fields'
      },
      parseIssues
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
