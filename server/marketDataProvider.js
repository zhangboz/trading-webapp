'use strict';

const crypto = require('node:crypto');
const { TIMEZONE, CALENDAR_ID, capability: calendarCapability } = require('./marketSessionCalendar');

const PROVIDER_CONTRACT_VERSION = 1;
const INGESTION_CONTRACT_VERSION = 1;
const MAX_INGESTED_BARS = 250_000;
const SYMBOL_PATTERN = /^(?=.{1,12}$)[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?$/;

class MarketDataProviderError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'MarketDataProviderError';
    this.status = status;
    this.apiCode = code;
    this.details = details;
  }
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizeProviderRequest(input, capability) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new MarketDataProviderError(400, 'INVALID_PROVIDER_REQUEST', 'Provider request must be a JSON object');
  }
  const details = [];
  const symbol = String(input.symbol || '').trim().toUpperCase();
  if (!SYMBOL_PATTERN.test(symbol)) details.push({ field: 'symbol', message: 'must be a valid 1-12 character ticker' });
  const timeframe = String(input.timeframe || '').trim().toLowerCase();
  if (!capability.timeframes.includes(timeframe)) details.push({ field: 'timeframe', message: `must be one of: ${capability.timeframes.join(', ')}` });
  const startDate = String(input.startDate || input.from || '');
  const endDate = String(input.endDate || input.to || '');
  if (!validDate(startDate)) details.push({ field: 'startDate', message: 'must use YYYY-MM-DD' });
  if (!validDate(endDate)) details.push({ field: 'endDate', message: 'must use YYYY-MM-DD' });
  if (validDate(startDate) && validDate(endDate) && startDate > endDate) details.push({ field: 'dateRange', message: 'startDate must not be after endDate' });
  const timezone = String(input.timezone || TIMEZONE);
  if (timezone !== TIMEZONE) details.push({ field: 'timezone', message: `must be ${TIMEZONE}` });
  const session = String(input.session || CALENDAR_ID);
  if (session !== CALENDAR_ID) details.push({ field: 'session', message: `must be ${CALENDAR_ID}` });
  const adjustmentStatus = String(input.adjustmentStatus || '').trim().toLowerCase();
  if (!capability.adjustmentStatuses.includes(adjustmentStatus)) details.push({ field: 'adjustmentStatus', message: `must be one of: ${capability.adjustmentStatuses.join(', ')}` });
  if (details.length) throw new MarketDataProviderError(400, 'INVALID_PROVIDER_REQUEST', 'Provider request validation failed', details);
  return { symbol, timeframe, startDate, endDate, timezone, session, adjustmentStatus };
}

function canonicalHash(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

function createProviderBar({ symbol, timestamp, timeframe, open, high, low, close, volume, source, provenance }) {
  return {
    contract: 'MarketBar',
    version: 1,
    symbol,
    timestamp,
    timeframe,
    open,
    high,
    low,
    close,
    volume,
    source,
    provenance
  };
}

function createIngestionResult({ provider, request, bars, retrievedAt, datasetIdentity, rawPayloadHash, metadata = {}, parseIssues = [] }) {
  if (!Array.isArray(bars)) throw new TypeError('Provider bars must be an array');
  if (bars.length > MAX_INGESTED_BARS) throw new MarketDataProviderError(413, 'PROVIDER_BAR_LIMIT_EXCEEDED', `A single ingestion may contain at most ${MAX_INGESTED_BARS} bars`);
  return {
    contract: 'MarketDataIngestion',
    version: INGESTION_CONTRACT_VERSION,
    provider: {
      contract: 'MarketDataProvider',
      version: PROVIDER_CONTRACT_VERSION,
      id: provider.id,
      adapterVersion: provider.adapterVersion,
      kind: provider.kind,
      label: provider.label
    },
    request,
    retrievedAt,
    datasetIdentity,
    rawPayloadHash,
    availableRange: {
      firstTimestamp: bars[0]?.timestamp || null,
      lastTimestamp: bars.at(-1)?.timestamp || null,
      barCount: bars.length
    },
    sessionAssumptions: {
      calendarId: CALENDAR_ID,
      calendarVersion: calendarCapability().calendarVersion,
      timezone: request.timezone,
      session: request.session,
      scope: 'regular core session only'
    },
    adjustment: {
      status: request.adjustmentStatus,
      explicitlyDeclared: true
    },
    metadata,
    parseIssues,
    bars
  };
}

class MarketDataProviderRegistry {
  constructor(providers = []) {
    this.providers = new Map();
    for (const provider of providers) this.register(provider);
  }

  register(provider) {
    if (!provider || typeof provider.capability !== 'function' || typeof provider.ingest !== 'function') throw new TypeError('A market-data provider requires capability() and ingest()');
    const capability = provider.capability();
    if (!capability.id || Number(capability.contractVersion) !== PROVIDER_CONTRACT_VERSION) throw new TypeError('Provider capability must declare a versioned ID');
    if (this.providers.has(capability.id)) throw new RangeError(`Duplicate market-data provider ${capability.id}`);
    this.providers.set(capability.id, provider);
    return this;
  }

  get(id) {
    const provider = this.providers.get(String(id || ''));
    if (!provider) throw new MarketDataProviderError(404, 'MARKET_DATA_PROVIDER_NOT_FOUND', `Market-data provider ${id} was not found`);
    return provider;
  }

  capabilities() {
    return {
      contract: 'MarketDataProviderCapabilityManifest',
      version: 1,
      providerContractVersion: PROVIDER_CONTRACT_VERSION,
      normalizedBarContract: { contract: 'MarketBar', version: 1, timeframes: ['1d', '1m'] },
      maximumBarsPerIngestion: MAX_INGESTED_BARS,
      calendar: calendarCapability(),
      providers: [...this.providers.values()].map(provider => provider.capability())
    };
  }

  async ingest(providerId, input) {
    const provider = this.get(providerId);
    const capability = provider.capability();
    const cacheOnly = String(input?.cacheMode || input?.mode || '').trim().toLowerCase() === 'cache-only';
    if (!capability.configured && capability.requiresCredential && !cacheOnly) {
      throw new MarketDataProviderError(503, 'MARKET_DATA_PROVIDER_NOT_CONFIGURED', `${capability.label} is unavailable because its required environment variable is not configured`);
    }
    const request = normalizeProviderRequest(input, capability);
    const result = await provider.ingest(request, input);
    if (result?.contract !== 'MarketDataIngestion' || Number(result.version) !== INGESTION_CONTRACT_VERSION) {
      throw new MarketDataProviderError(502, 'INVALID_PROVIDER_RESPONSE', `Provider ${providerId} returned an unsupported ingestion contract`);
    }
    return result;
  }
}

module.exports = {
  INGESTION_CONTRACT_VERSION,
  MAX_INGESTED_BARS,
  MarketDataProviderError,
  MarketDataProviderRegistry,
  PROVIDER_CONTRACT_VERSION,
  canonicalHash,
  createIngestionResult,
  createProviderBar,
  normalizeProviderRequest
};
