'use strict';

const {
  PROVIDER_CONTRACT_VERSION,
  canonicalHash,
  createIngestionResult,
  createProviderBar
} = require('./marketDataProvider');

const CSV_PROVIDER_ID = 'csv-import';
const CSV_ADAPTER_VERSION = 1;
const PROVENANCE_MANIFEST_CONTRACT = 'MarketDataProvenanceManifest';
const PROVENANCE_MANIFEST_VERSION = 1;
const MAX_CSV_BYTES = 5 * 1024 * 1024;
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function normalizeProvenanceManifest(value, { request, rawPayloadHash, rowCount }) {
  if (value == null || value === '') return null;
  let input = value;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch {
      const error = new Error('provenanceManifest must be valid JSON');
      error.status = 400;
      error.apiCode = 'CSV_INVALID_PROVENANCE_MANIFEST';
      throw error;
    }
  }
  const details = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const error = new Error('provenanceManifest must be a JSON object');
    error.status = 400;
    error.apiCode = 'CSV_INVALID_PROVENANCE_MANIFEST';
    throw error;
  }
  const text = (field, { minimum = 1, maximum = 500, optional = false } = {}) => {
    const normalized = String(input[field] ?? '').trim();
    if (!normalized && optional) return null;
    if (normalized.length < minimum || normalized.length > maximum) details.push({ field, message: `must contain ${minimum}-${maximum} characters` });
    return normalized;
  };
  const httpsUrl = field => {
    const normalized = text(field, { maximum: 2_000 });
    try {
      const parsed = new URL(normalized);
      if (parsed.protocol !== 'https:') throw new Error('not HTTPS');
    } catch { details.push({ field, message: 'must be an absolute HTTPS URL' }); }
    return normalized;
  };
  const contract = text('contract', { maximum: 80 });
  const version = Number(input.version);
  if (contract !== PROVENANCE_MANIFEST_CONTRACT) details.push({ field: 'contract', message: `must be ${PROVENANCE_MANIFEST_CONTRACT}` });
  if (version !== PROVENANCE_MANIFEST_VERSION) details.push({ field: 'version', message: `must be ${PROVENANCE_MANIFEST_VERSION}` });
  const sourceName = text('sourceName', { minimum: 2, maximum: 120 });
  const homepageUrl = input.homepageUrl ? httpsUrl('homepageUrl') : null;
  const sourceUrl = httpsUrl('sourceUrl');
  const termsUrl = httpsUrl('termsUrl');
  const parsedRetrievedAt = new Date(input.retrievedAt);
  if (!input.retrievedAt || !Number.isFinite(parsedRetrievedAt.getTime())) details.push({ field: 'retrievedAt', message: 'must be a valid ISO-8601 timestamp' });
  const symbol = text('symbol', { maximum: 12 }).toUpperCase();
  if (symbol !== request.symbol) details.push({ field: 'symbol', message: `must match request symbol ${request.symbol}` });
  const exchange = text('exchange', { maximum: 80, optional: true });
  const timezone = text('timezone', { maximum: 80 });
  if (timezone !== request.timezone) details.push({ field: 'timezone', message: `must match request timezone ${request.timezone}` });
  const timeframe = text('timeframe', { maximum: 10 }).toLowerCase();
  if (timeframe !== request.timeframe) details.push({ field: 'timeframe', message: `must match request timeframe ${request.timeframe}` });
  const adjustmentPolicy = text('adjustmentPolicy', { maximum: 80 }).toLowerCase();
  if (adjustmentPolicy !== request.adjustmentStatus) details.push({ field: 'adjustmentPolicy', message: `must match request adjustmentStatus ${request.adjustmentStatus}` });
  const checksum = input.checksum;
  const checksumAlgorithm = String(checksum?.algorithm || '').trim().toLowerCase();
  const checksumValue = String(checksum?.value || '').trim().toLowerCase();
  if (checksumAlgorithm !== 'sha256') details.push({ field: 'checksum.algorithm', message: 'must be sha256' });
  if (!SHA256_PATTERN.test(checksumValue)) details.push({ field: 'checksum.value', message: 'must be a 64-character lowercase SHA-256 digest' });
  else if (checksumValue !== rawPayloadHash) details.push({ field: 'checksum.value', message: 'does not match the submitted CSV bytes' });
  const declaredRowCount = Number(input.rowCount);
  if (!Number.isSafeInteger(declaredRowCount) || declaredRowCount < 1) details.push({ field: 'rowCount', message: 'must be a positive integer' });
  else if (declaredRowCount !== rowCount) details.push({ field: 'rowCount', message: `must match the submitted CSV row count ${rowCount}` });
  if (input.localResearchUsePermitted !== true) details.push({ field: 'localResearchUsePermitted', message: 'must be true before importing the export' });
  if (input.localStoragePermitted !== true) details.push({ field: 'localStoragePermitted', message: 'must be true before storing the export' });
  const redistributionPolicy = String(input.redistributionPolicy || '').trim().toLowerCase();
  if (!['permitted', 'restricted', 'unknown'].includes(redistributionPolicy)) details.push({ field: 'redistributionPolicy', message: 'must be permitted, restricted, or unknown' });
  const importWarnings = input.importWarnings == null ? [] : input.importWarnings;
  if (!Array.isArray(importWarnings) || importWarnings.length > 50 || importWarnings.some(item => typeof item !== 'string' || !item.trim() || item.length > 500)) {
    details.push({ field: 'importWarnings', message: 'must contain at most 50 non-empty strings of at most 500 characters' });
  }
  const licenseNotes = text('licenseNotes', { maximum: 2_000, optional: true });
  if (details.length) {
    const error = new Error('CSV provenance manifest validation failed');
    error.status = 400;
    error.apiCode = 'CSV_INVALID_PROVENANCE_MANIFEST';
    error.details = details;
    throw error;
  }
  return {
    contract: PROVENANCE_MANIFEST_CONTRACT,
    version: PROVENANCE_MANIFEST_VERSION,
    sourceName,
    homepageUrl,
    sourceUrl,
    termsUrl,
    retrievedAt: parsedRetrievedAt.toISOString(),
    symbol,
    exchange,
    timezone,
    timeframe,
    adjustmentPolicy,
    checksum: { algorithm: 'sha256', value: checksumValue },
    rowCount: declaredRowCount,
    localResearchUsePermitted: true,
    localStoragePermitted: true,
    redistributionPolicy,
    importWarnings: importWarnings.map(item => item.trim()),
    licenseNotes
  };
}

function parseCsvRecords(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"') {
      if (field.length) throw new Error('A quoted CSV field must begin at the start of the field');
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\n') {
      row.push(field.replace(/\r$/, ''));
      if (row.some(value => value.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error('CSV contains an unterminated quoted field');
  row.push(field.replace(/\r$/, ''));
  if (row.some(value => value.trim() !== '')) rows.push(row);
  return rows;
}

function numericCell(value, field, rowNumber, issues) {
  const raw = String(value ?? '').trim();
  if (!NUMBER_PATTERN.test(raw)) {
    issues.push({ severity: 'error', code: 'CSV_INVALID_NUMBER', message: `${field} must be a finite number.`, evidence: { row: rowNumber, field, value: raw } });
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    issues.push({ severity: 'error', code: 'CSV_INVALID_NUMBER', message: `${field} must be a finite number.`, evidence: { row: rowNumber, field, value: raw } });
    return null;
  }
  return parsed;
}

function timestampCell(value, timeframe, rowNumber, issues) {
  const raw = String(value ?? '').trim();
  if (timeframe === '1d' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T00:00:00.000Z`;
  const instant = new Date(raw);
  if (!raw || !Number.isFinite(instant.getTime()) || (timeframe === '1m' && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw))) {
    issues.push({ severity: 'error', code: 'CSV_INVALID_TIMESTAMP', message: timeframe === '1m'
      ? 'Minute CSV timestamps must be ISO-8601 instants with Z or an explicit UTC offset.'
      : 'Daily CSV dates must use YYYY-MM-DD or a valid ISO-8601 timestamp.', evidence: { row: rowNumber, value: raw } });
    return null;
  }
  return instant.toISOString();
}

function createCsvMarketDataProvider({ now = () => new Date() } = {}) {
  const capability = () => ({
    contract: 'MarketDataProviderCapability',
    contractVersion: PROVIDER_CONTRACT_VERSION,
    id: CSV_PROVIDER_ID,
    adapterVersion: CSV_ADAPTER_VERSION,
    kind: 'csv',
    label: 'CSV import',
    configured: true,
    requiresCredential: false,
    timeframes: ['1d', '1m'],
    adjustmentStatuses: ['raw', 'provider-adjusted'],
    input: {
      transport: 'csvText',
      maximumBytes: MAX_CSV_BYTES,
      requiredColumns: ['open', 'high', 'low', 'close', 'volume'],
      timestampColumns: { '1d': ['date', 'timestamp'], '1m': ['timestamp'] },
      optionalColumns: ['symbol'],
      optionalProvenanceManifest: {
        contract: PROVENANCE_MANIFEST_CONTRACT,
        version: PROVENANCE_MANIFEST_VERSION,
        checksum: 'SHA-256 of the exact submitted CSV bytes',
        crossCheckedFields: ['symbol', 'timezone', 'timeframe', 'adjustmentPolicy', 'rowCount']
      }
    },
    semantics: [
      'Rows remain in submitted order so non-monotonic input is diagnosed rather than silently sorted.',
      'Daily dates use a midnight-UTC session-date anchor and are never relabelled as intraday data.',
      'Minute timestamps require an explicit offset or Z and are converted only to the equivalent canonical UTC instant.',
      'Adjustment status is user-declared; the adapter never computes or invents adjustments.'
    ]
  });

  async function ingest(request, rawInput) {
    const csvText = typeof rawInput.csvText === 'string' ? rawInput.csvText : '';
    const byteLength = Buffer.byteLength(csvText, 'utf8');
    if (!csvText.trim()) {
      const error = new Error('csvText is required');
      error.status = 400;
      error.apiCode = 'CSV_TEXT_REQUIRED';
      throw error;
    }
    if (byteLength > MAX_CSV_BYTES) {
      const error = new Error(`CSV input exceeds the ${MAX_CSV_BYTES}-byte limit`);
      error.status = 413;
      error.apiCode = 'CSV_SIZE_LIMIT_EXCEEDED';
      throw error;
    }
    let records;
    try { records = parseCsvRecords(csvText); } catch (parseError) {
      const error = new Error(parseError.message);
      error.status = 400;
      error.apiCode = 'CSV_PARSE_FAILED';
      throw error;
    }
    if (records.length < 2) {
      const error = new Error('CSV input requires a header and at least one data row');
      error.status = 400;
      error.apiCode = 'CSV_NO_DATA_ROWS';
      throw error;
    }
    const headers = records[0].map((value, index) => index === 0 ? value.replace(/^\uFEFF/, '').trim().toLowerCase() : value.trim().toLowerCase());
    const duplicateHeaders = headers.filter((value, index) => headers.indexOf(value) !== index);
    const timestampHeader = request.timeframe === '1d'
      ? (headers.includes('timestamp') ? 'timestamp' : 'date')
      : 'timestamp';
    const required = [timestampHeader, 'open', 'high', 'low', 'close', 'volume'];
    const missing = required.filter(header => !headers.includes(header));
    if (missing.length || duplicateHeaders.length) {
      const error = new Error('CSV header validation failed');
      error.status = 400;
      error.apiCode = 'CSV_INVALID_HEADER';
      error.details = [
        ...(missing.length ? [{ field: 'header', message: `missing columns: ${missing.join(', ')}` }] : []),
        ...(duplicateHeaders.length ? [{ field: 'header', message: `duplicate columns: ${[...new Set(duplicateHeaders)].join(', ')}` }] : [])
      ];
      throw error;
    }
    const column = name => headers.indexOf(name);
    const retrievedAt = now().toISOString();
    const rawPayloadHash = canonicalHash(csvText);
    const provenanceManifest = normalizeProvenanceManifest(rawInput.provenanceManifest, {
      request,
      rawPayloadHash,
      rowCount: records.length - 1
    });
    const provenanceManifestHash = provenanceManifest ? canonicalHash(provenanceManifest) : null;
    const datasetIdentity = `csv-v${CSV_ADAPTER_VERSION}:${rawPayloadHash}`;
    const parseIssues = [];
    const bars = [];
    for (let index = 1; index < records.length; index += 1) {
      const cells = records[index];
      const rowNumber = index + 1;
      if (cells.length !== headers.length) {
        parseIssues.push({ severity: 'error', code: 'CSV_COLUMN_COUNT_MISMATCH', message: 'CSV row has a different number of fields than the header.', evidence: { row: rowNumber, expected: headers.length, observed: cells.length } });
        continue;
      }
      const timestamp = timestampCell(cells[column(timestampHeader)], request.timeframe, rowNumber, parseIssues);
      const values = Object.fromEntries(['open', 'high', 'low', 'close', 'volume'].map(name => [name, numericCell(cells[column(name)], name, rowNumber, parseIssues)]));
      if (!timestamp || Object.values(values).some(value => value == null)) continue;
      const rowSymbol = column('symbol') >= 0 ? String(cells[column('symbol')] || '').trim().toUpperCase() : request.symbol;
      const provenance = {
        provider: CSV_PROVIDER_ID,
        providerVersion: CSV_ADAPTER_VERSION,
        providerKind: 'csv',
        datasetIdentity,
        rawPayloadHash,
        retrievedAt,
        requestedRange: { startDate: request.startDate, endDate: request.endDate },
        timezone: request.timezone,
        session: request.session,
        adjustmentStatus: request.adjustmentStatus,
        csvRow: rowNumber,
        submittedTimestamp: cells[column(timestampHeader)]
      };
      if (provenanceManifestHash) provenance.provenanceManifestHash = provenanceManifestHash;
      bars.push(createProviderBar({
        symbol: rowSymbol,
        timestamp,
        timeframe: request.timeframe,
        ...values,
        source: 'CSV',
        provenance
      }));
    }
    return createIngestionResult({
      provider: { id: CSV_PROVIDER_ID, adapterVersion: CSV_ADAPTER_VERSION, kind: 'csv', label: 'CSV import' },
      request,
      bars,
      retrievedAt,
      datasetIdentity,
      rawPayloadHash,
      metadata: {
        submittedRows: records.length - 1,
        acceptedRows: bars.length,
        header: headers,
        provenanceManifest,
        provenanceManifestHash
      },
      parseIssues
    });
  }

  return { capability, ingest };
}

module.exports = {
  CSV_ADAPTER_VERSION,
  CSV_PROVIDER_ID,
  MAX_CSV_BYTES,
  PROVENANCE_MANIFEST_CONTRACT,
  PROVENANCE_MANIFEST_VERSION,
  createCsvMarketDataProvider,
  normalizeProvenanceManifest,
  parseCsvRecords
};
