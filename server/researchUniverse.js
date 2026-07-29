'use strict';

const crypto = require('node:crypto');
const { canonicalValue } = require('./marketDataSnapshot');

const RESEARCH_UNIVERSE_DEFINITION_VERSION = 1;
const UNIVERSE_SNAPSHOT_VERSION = 1;
const UNIVERSE_ACQUISITION_PLAN_VERSION = 1;
const MAX_UNIVERSE_SERIES = 50;
const MAX_PROJECTED_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_PROJECTED_UPSTREAM_REQUESTS = 16;
const DEFAULT_PROJECTED_BYTES_PER_BAR = 384;
const SYMBOL_PATTERN = /^(?=.{1,12}$)[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

class ResearchUniverseValidationError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ResearchUniverseValidationError';
    this.status = 400;
    this.apiCode = code;
    if (details) this.details = details;
  }
}

function hashCanonical(value) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)))
    .digest('hex');
}

function validDate(value) {
  if (!DATE_PATTERN.test(String(value || ''))) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function requiredText(value, field, { minimum = 1, maximum = 160 } = {}) {
  const normalized = String(value || '').trim();
  if (normalized.length < minimum || normalized.length > maximum) {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      `${field} must contain ${minimum}-${maximum} characters`,
      { field }
    );
  }
  return normalized;
}

function normalizeSymbol(value, field) {
  const symbol = String(value || '').trim().toUpperCase();
  if (!SYMBOL_PATTERN.test(symbol)) {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      `${field} must be a valid 1-12 character ticker`,
      { field }
    );
  }
  return symbol;
}

function normalizeSeries(input, ordinal, role) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      `${role === 'member' ? 'members' : 'supportSeries'}[${ordinal}] must be an object`
    );
  }
  const symbol = normalizeSymbol(input.symbol, `${role === 'member' ? 'members' : 'supportSeries'}[${ordinal}].symbol`);
  const category = requiredText(input.category, `${symbol}.category`, { maximum: 60 })
    .toLowerCase()
    .replace(/\s+/g, '-');
  const normalized = {
    ordinal,
    symbol,
    name: requiredText(input.name || symbol, `${symbol}.name`, { maximum: 80 }),
    category,
    role
  };
  if (role === 'support') {
    normalized.purpose = requiredText(input.purpose, `${symbol}.purpose`, { maximum: 120 });
    normalized.optional = input.optional !== false;
  }
  return normalized;
}

function definitionPayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      'Research universe definition must be an object'
    );
  }
  const id = requiredText(input.id, 'id', { minimum: 3, maximum: 80 }).toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      'id must be a lowercase kebab-case identifier',
      { field: 'id' }
    );
  }
  const membersInput = Array.isArray(input.members) ? input.members : [];
  const supportInput = Array.isArray(input.supportSeries) ? input.supportSeries : [];
  if (!membersInput.length) {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      'A research universe requires at least one member',
      { field: 'members' }
    );
  }
  if (membersInput.length + supportInput.length > MAX_UNIVERSE_SERIES) {
    throw new ResearchUniverseValidationError(
      'UNIVERSE_MEMBER_LIMIT_EXCEEDED',
      `A research universe may contain at most ${MAX_UNIVERSE_SERIES} members and support series combined`,
      {
        memberCount: membersInput.length,
        supportSeriesCount: supportInput.length,
        limit: MAX_UNIVERSE_SERIES
      }
    );
  }
  const members = membersInput.map((member, index) => normalizeSeries(member, index, 'member'));
  const supportSeries = supportInput.map((member, index) => normalizeSeries(member, members.length + index, 'support'));
  const duplicates = [...members, ...supportSeries]
    .map(item => item.symbol)
    .filter((symbol, index, symbols) => symbols.indexOf(symbol) !== index);
  if (duplicates.length) {
    throw new ResearchUniverseValidationError(
      'DUPLICATE_UNIVERSE_SYMBOL',
      `A symbol may appear only once in a research universe: ${[...new Set(duplicates)].join(', ')}`,
      { symbols: [...new Set(duplicates)] }
    );
  }
  const startDate = String(input.requestedRange?.startDate || '');
  const endDate = String(input.requestedRange?.endDate || '');
  if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      'requestedRange must contain an ordered YYYY-MM-DD startDate and endDate',
      { field: 'requestedRange' }
    );
  }
  const providerId = requiredText(input.provider?.id, 'provider.id', { maximum: 80 });
  const providerKind = requiredText(input.provider?.kind, 'provider.kind', { maximum: 40 });
  if (providerKind === 'demo' || providerKind.includes('synthetic')) {
    throw new ResearchUniverseValidationError(
      'SYNTHETIC_UNIVERSE_PROVIDER_FORBIDDEN',
      'Research universes cannot declare a demo or synthetic provider'
    );
  }
  const timeframe = String(input.timeframe || '').trim().toLowerCase();
  if (timeframe !== '1d') {
    throw new ResearchUniverseValidationError(
      'INVALID_RESEARCH_UNIVERSE_DEFINITION',
      'The first research-universe contract supports only the 1d timeframe',
      { field: 'timeframe' }
    );
  }
  return {
    contract: 'ResearchUniverseDefinition',
    version: RESEARCH_UNIVERSE_DEFINITION_VERSION,
    id,
    name: requiredText(input.name, 'name', { minimum: 2, maximum: 80 }),
    description: requiredText(input.description, 'description', { minimum: 2, maximum: 400 }),
    timeframe,
    provider: {
      id: providerId,
      kind: providerKind,
      adjustmentStatus: requiredText(input.provider?.adjustmentStatus, 'provider.adjustmentStatus', { maximum: 40 })
    },
    requestedRange: { startDate, endDate },
    members,
    supportSeries
  };
}

function createResearchUniverseDefinition(input) {
  const payload = definitionPayload(input);
  return { ...payload, hash: hashCanonical(payload) };
}

const CROSS_ASSET_ETF_CORE_V1 = createResearchUniverseDefinition({
  id: 'cross-asset-etf-core-v1',
  name: 'Cross-asset ETF core',
  description: 'A compact daily ETF panel spanning US and international equities, government and credit bonds, and real assets.',
  timeframe: '1d',
  provider: {
    id: 'tiingo-eod',
    kind: 'real-provider',
    adjustmentStatus: 'provider-adjusted'
  },
  requestedRange: {
    startDate: '2010-01-01',
    endDate: '2026-07-28'
  },
  members: [
    { symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', category: 'us-equity' },
    { symbol: 'QQQ', name: 'Invesco QQQ Trust', category: 'us-equity' },
    { symbol: 'IWM', name: 'iShares Russell 2000 ETF', category: 'us-equity' },
    { symbol: 'VTI', name: 'Vanguard Total Stock Market ETF', category: 'us-equity' },
    { symbol: 'EFA', name: 'iShares MSCI EAFE ETF', category: 'international-equity' },
    { symbol: 'EEM', name: 'iShares MSCI Emerging Markets ETF', category: 'international-equity' },
    { symbol: 'TLT', name: 'iShares 20+ Year Treasury Bond ETF', category: 'government-inflation-bonds' },
    { symbol: 'SHY', name: 'iShares 1-3 Year Treasury Bond ETF', category: 'government-inflation-bonds' },
    { symbol: 'TIP', name: 'iShares TIPS Bond ETF', category: 'government-inflation-bonds' },
    { symbol: 'AGG', name: 'iShares Core U.S. Aggregate Bond ETF', category: 'core-credit-bonds' },
    { symbol: 'LQD', name: 'iShares iBoxx Investment Grade Corporate Bond ETF', category: 'core-credit-bonds' },
    { symbol: 'HYG', name: 'iShares iBoxx High Yield Corporate Bond ETF', category: 'core-credit-bonds' },
    { symbol: 'GLD', name: 'SPDR Gold Shares', category: 'real-assets' },
    { symbol: 'DBC', name: 'Invesco DB Commodity Index Tracking Fund', category: 'real-assets' },
    { symbol: 'VNQ', name: 'Vanguard Real Estate ETF', category: 'real-assets' }
  ],
  supportSeries: [
    {
      symbol: 'BIL',
      name: 'SPDR Bloomberg 1-3 Month T-Bill ETF',
      category: 'cash-proxy',
      purpose: 'Optional investable proxy for cash-return sensitivity analysis',
      optional: true
    }
  ]
});

module.exports = {
  CROSS_ASSET_ETF_CORE_V1,
  DEFAULT_PROJECTED_BYTES_PER_BAR,
  MAX_PROJECTED_RESPONSE_BYTES,
  MAX_PROJECTED_UPSTREAM_REQUESTS,
  MAX_UNIVERSE_SERIES,
  RESEARCH_UNIVERSE_DEFINITION_VERSION,
  ResearchUniverseValidationError,
  UNIVERSE_ACQUISITION_PLAN_VERSION,
  UNIVERSE_SNAPSHOT_VERSION,
  createResearchUniverseDefinition,
  hashCanonical,
  validDate
};
