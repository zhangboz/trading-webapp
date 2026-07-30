'use strict';

const { MarketDataProviderError, canonicalHash } = require('./marketDataProvider');
const { dateInTimeZone, sessionForDate, sessionsBetween } = require('./marketSessionCalendar');

const TIINGO_CACHE_CONTRACT_VERSION = 1;
const TIINGO_CACHE_ADAPTER_VERSION = 2;
const TIINGO_PROVIDER_ID = 'tiingo-eod';
const TIINGO_EOD_BASE_URL = 'https://api.tiingo.com/tiingo/daily';
const CACHE_MODES = Object.freeze(['cache-only', 'cache-first', 'refresh-tail', 'force-revalidate']);
const LOCAL_LIMITS = Object.freeze({
  rollingHourRequests: 40,
  dailyRequests: 800,
  monthlyUniqueSymbols: 400,
  monthlyResponseBytes: 750 * 1024 * 1024,
  maximumConcurrentRequests: 1
});
const SYMBOL_PATTERN = /^(?=.{1,12}$)[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?$/;

function isoDate(value) {
  return value.toISOString().slice(0, 10);
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDate(date);
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && isoDate(parsed) === value;
}

function parseJson(value, fallback = null) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function safeHeader(response, name) {
  try { return response?.headers?.get?.(name) || null; } catch { return null; }
}

function normalizeMode(value) {
  const mode = String(value || 'cache-first').trim().toLowerCase();
  if (!CACHE_MODES.includes(mode)) {
    throw new MarketDataProviderError(400, 'TIINGO_INVALID_CACHE_MODE', `cacheMode must be one of: ${CACHE_MODES.join(', ')}`);
  }
  return mode;
}

function mergeIntervals(intervals) {
  const sorted = intervals
    .filter(item => validDate(item.startDate) && validDate(item.endDate) && item.startDate <= item.endDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
  const merged = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (!previous || interval.startDate > addDays(previous.endDate, 1)) merged.push({ ...interval });
    else if (interval.endDate > previous.endDate) previous.endDate = interval.endDate;
  }
  return merged;
}

function uncoveredIntervals(startDate, endDate, covered) {
  const result = [];
  let cursor = startDate;
  for (const interval of mergeIntervals(covered)) {
    if (interval.endDate < cursor || interval.startDate > endDate) continue;
    if (interval.startDate > cursor) result.push({ startDate: cursor, endDate: addDays(interval.startDate, -1) });
    if (interval.endDate >= cursor) cursor = addDays(interval.endDate, 1);
    if (cursor > endDate) break;
  }
  if (cursor <= endDate) result.push({ startDate: cursor, endDate });
  return result;
}

function parseRetryAfter(value, now) {
  const normalized = String(value || '').trim();
  if (/^\d+$/.test(normalized)) return new Date(now.getTime() + Number(normalized) * 1000).toISOString();
  const parsed = new Date(normalized);
  if (normalized && Number.isFinite(parsed.getTime()) && parsed > now) return parsed.toISOString();
  return new Date(now.getTime() + 60 * 60 * 1000).toISOString();
}

function rowFromDatabase(row) {
  return {
    symbol: row.symbol,
    sessionDate: row.session_date,
    open: Number(row.raw_open),
    high: Number(row.raw_high),
    low: Number(row.raw_low),
    close: Number(row.raw_close),
    volume: Number(row.raw_volume),
    adjOpen: Number(row.adjusted_open),
    adjHigh: Number(row.adjusted_high),
    adjLow: Number(row.adjusted_low),
    adjClose: Number(row.adjusted_close),
    adjVolume: Number(row.adjusted_volume),
    splitFactor: row.split_factor == null ? null : Number(row.split_factor),
    divCash: row.dividend_cash == null ? null : Number(row.dividend_cash),
    retrievedAt: row.retrieved_at,
    adapterVersion: Number(row.adapter_version),
    responseHash: row.response_hash,
    acquisitionId: row.acquisition_id,
    rowHash: row.row_hash
  };
}

function normalizedTiingoRow(symbol, input, retrievedAt, responseHash, acquisitionId) {
  const sessionDate = String(input?.date || '').slice(0, 10);
  const numericFields = {
    open: Number(input?.open), high: Number(input?.high), low: Number(input?.low), close: Number(input?.close), volume: Number(input?.volume),
    adjOpen: Number(input?.adjOpen), adjHigh: Number(input?.adjHigh), adjLow: Number(input?.adjLow), adjClose: Number(input?.adjClose), adjVolume: Number(input?.adjVolume)
  };
  const invalidFields = Object.entries(numericFields).filter(([, value]) => !Number.isFinite(value)).map(([field]) => field);
  if (!validDate(sessionDate) || invalidFields.length) {
    throw new MarketDataProviderError(502, 'TIINGO_INVALID_RESPONSE_ROW', 'Tiingo returned a row with an invalid date or OHLCV field', {
      provider: TIINGO_PROVIDER_ID,
      date: validDate(sessionDate) ? sessionDate : null,
      invalidFields
    });
  }
  const splitFactor = Number.isFinite(Number(input?.splitFactor)) ? Number(input.splitFactor) : null;
  const divCash = Number.isFinite(Number(input?.divCash)) ? Number(input.divCash) : null;
  const hashInput = { symbol, sessionDate, ...numericFields, splitFactor, divCash };
  return {
    ...hashInput,
    retrievedAt,
    adapterVersion: TIINGO_CACHE_ADAPTER_VERSION,
    responseHash,
    acquisitionId,
    rowHash: canonicalHash(hashInput)
  };
}

function createTiingoCacheService({
  queryAll,
  queryOne,
  runSQL,
  write,
  fetchImpl,
  apiKey = null,
  now = () => new Date(),
  schedulerEnabled = false
}) {
  if (![queryAll, queryOne, runSQL, write, fetchImpl].every(item => typeof item === 'function')) {
    throw new TypeError('Tiingo cache service requires database and fetch implementations');
  }
  const inflight = new Map();
  let upstreamQueue = Promise.resolve();
  const secret = () => typeof apiKey === 'function' ? apiKey() : apiKey;

  function currentTime() {
    const value = now();
    const parsed = value instanceof Date ? new Date(value) : new Date(value);
    if (!Number.isFinite(parsed.getTime())) throw new TypeError('Tiingo cache clock returned an invalid date');
    return parsed;
  }

  function lastCompletedSession() {
    const instant = currentTime();
    let date = dateInTimeZone(instant);
    for (let attempts = 0; attempts < 15; attempts += 1) {
      const session = sessionForDate(date);
      if (session.isOpen && instant.getTime() >= new Date(session.closeTimestamp).getTime()) return date;
      date = addDays(date, -1);
    }
    throw new MarketDataProviderError(500, 'TIINGO_CALENDAR_RESOLUTION_FAILED', 'Could not determine the last completed US trading session');
  }

  function normalizeRequest(input = {}) {
    const symbol = String(input.symbol || '').trim().toUpperCase();
    if (!SYMBOL_PATTERN.test(symbol)) throw new MarketDataProviderError(400, 'TIINGO_INVALID_SYMBOL', 'symbol must be a valid US ticker');
    const startDate = String(input.startDate || input.from || '');
    const requestedEndDate = String(input.endDate || input.to || '');
    if (!validDate(startDate) || !validDate(requestedEndDate) || startDate > requestedEndDate) {
      throw new MarketDataProviderError(400, 'TIINGO_INVALID_RANGE', 'startDate and endDate must be an ordered YYYY-MM-DD range');
    }
    const completedThrough = lastCompletedSession();
    const endDate = requestedEndDate < completedThrough ? requestedEndDate : completedThrough;
    if (startDate > endDate) {
      throw new MarketDataProviderError(409, 'TIINGO_NO_COMPLETED_SESSIONS', 'The requested range does not contain a completed US trading session', { completedThrough });
    }
    const cacheMode = normalizeMode(input.cacheMode || input.mode);
    const tailSessions = Math.min(20, Math.max(1, Number(input.tailSessions) || 5));
    return { symbol, startDate, endDate, requestedEndDate, completedThrough, cacheMode, tailSessions };
  }

  function coverageIntervals(symbol) {
    return queryAll(`SELECT requested_start_date, requested_end_date FROM tiingo_cache_acquisitions
      WHERE symbol = ? ORDER BY requested_start_date ASC, requested_end_date ASC`, [symbol])
      .map(row => ({ startDate: row.requested_start_date, endDate: row.requested_end_date }));
  }

  function readRows(symbol, startDate, endDate) {
    return queryAll(`SELECT * FROM tiingo_cache_bars WHERE symbol = ? AND session_date BETWEEN ? AND ? ORDER BY session_date ASC`, [symbol, startDate, endDate])
      .map(rowFromDatabase);
  }

  function tailInterval(request) {
    const sessions = sessionsBetween(request.startDate, request.endDate).filter(item => item.isOpen);
    const tail = sessions.slice(-request.tailSessions);
    if (!tail.length) return [];
    return [{ startDate: tail[0].date, endDate: tail.at(-1).date }];
  }

  function plannedIntervals(request) {
    if (request.cacheMode === 'cache-only') return [];
    if (request.cacheMode === 'force-revalidate') return [{ startDate: request.startDate, endDate: request.endDate }];
    if (request.cacheMode === 'refresh-tail') return tailInterval(request);
    return uncoveredIntervals(request.startDate, request.endDate, coverageIntervals(request.symbol));
  }

  function ledgerRows() {
    return queryAll('SELECT * FROM tiingo_request_ledger ORDER BY id ASC');
  }

  function budgetStatus() {
    const instant = currentTime();
    const hourStart = instant.getTime() - 60 * 60 * 1000;
    const dayStart = Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), instant.getUTCDate());
    const monthStart = Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), 1);
    const rows = ledgerRows().filter(row => Number(row.upstream_request_count) > 0);
    const atOrAfter = (row, threshold) => new Date(row.request_time).getTime() >= threshold;
    const hourlyRequests = rows.filter(row => atOrAfter(row, hourStart)).reduce((sum, row) => sum + Number(row.upstream_request_count), 0);
    const dailyRequests = rows.filter(row => atOrAfter(row, dayStart)).reduce((sum, row) => sum + Number(row.upstream_request_count), 0);
    const monthlyRows = rows.filter(row => atOrAfter(row, monthStart));
    const monthlySymbols = [...new Set(monthlyRows.map(row => row.symbol))].sort();
    const monthlyResponseBytes = monthlyRows.reduce((sum, row) => sum + Number(row.response_bytes || 0), 0);
    const retryAfterUntil = rows.map(row => row.retry_after_until).filter(Boolean).sort().at(-1) || null;
    const rateLimitHold = retryAfterUntil && new Date(retryAfterUntil).getTime() > instant.getTime() ? retryAfterUntil : null;
    const meters = {
      rollingHourRequests: { used: hourlyRequests, limit: LOCAL_LIMITS.rollingHourRequests },
      dailyRequests: { used: dailyRequests, limit: LOCAL_LIMITS.dailyRequests },
      monthlyUniqueSymbols: { used: monthlySymbols.length, limit: LOCAL_LIMITS.monthlyUniqueSymbols },
      monthlyResponseBytes: { used: monthlyResponseBytes, limit: LOCAL_LIMITS.monthlyResponseBytes }
    };
    const warnings = Object.entries(meters)
      .filter(([, meter]) => meter.used / meter.limit >= 0.8)
      .map(([name, meter]) => `${name} is at ${Math.round((meter.used / meter.limit) * 100)}% of the app-local limit`);
    if (rateLimitHold) warnings.push(`Tiingo requests are paused until ${rateLimitHold} after an HTTP 429 response`);
    return {
      contract: 'TiingoBudgetStatus',
      version: 1,
      provider: TIINGO_PROVIDER_ID,
      appOnly: true,
      note: "This ledger tracks only this application's requests; Tiingo usage by other clients is not visible here.",
      limits: LOCAL_LIMITS,
      usage: meters,
      monthlySymbols,
      rateLimitHoldUntil: rateLimitHold,
      warnings
    };
  }

  function isNewMonthlySymbol(symbol, budget = budgetStatus()) {
    return !budget.monthlySymbols.includes(symbol);
  }

  function budgetDecision({ calls, symbol }) {
    const budget = budgetStatus();
    const newSymbols = calls > 0 && isNewMonthlySymbol(symbol, budget) ? 1 : 0;
    const reasons = [];
    if (budget.rateLimitHoldUntil) reasons.push('rate-limit-hold');
    if (budget.usage.rollingHourRequests.used + calls > LOCAL_LIMITS.rollingHourRequests) reasons.push('rolling-hour-request-limit');
    if (budget.usage.dailyRequests.used + calls > LOCAL_LIMITS.dailyRequests) reasons.push('daily-request-limit');
    if (budget.usage.monthlyUniqueSymbols.used + newSymbols > LOCAL_LIMITS.monthlyUniqueSymbols) reasons.push('monthly-unique-symbol-limit');
    if (budget.usage.monthlyResponseBytes.used >= LOCAL_LIMITS.monthlyResponseBytes) reasons.push('monthly-response-byte-limit');
    return { allowed: reasons.length === 0, reasons, newSymbols, budget };
  }

  function estimate(input) {
    const request = normalizeRequest(input);
    const intervals = plannedIntervals(request);
    const decision = budgetDecision({ calls: intervals.length, symbol: request.symbol });
    const cachedRows = readRows(request.symbol, request.startDate, request.endDate);
    const covered = coverageIntervals(request.symbol);
    return {
      contract: 'TiingoIngestionEstimate',
      version: 1,
      provider: TIINGO_PROVIDER_ID,
      symbol: request.symbol,
      requestedRange: { startDate: request.startDate, endDate: request.requestedEndDate },
      effectiveRange: { startDate: request.startDate, endDate: request.endDate },
      lastCompletedSession: request.completedThrough,
      cacheMode: request.cacheMode,
      estimatedUpstreamRequests: intervals.length,
      estimatedNewSymbols: decision.newSymbols,
      networkIntervals: intervals,
      cachedBarCount: cachedRows.length,
      fullyCovered: uncoveredIntervals(request.startDate, request.endDate, covered).length === 0,
      allowedByLocalBudget: decision.allowed,
      blockingReasons: decision.reasons,
      budget: decision.budget
    };
  }

  function writeLedger(entry) {
    write(() => runSQL(`INSERT INTO tiingo_request_ledger (
      request_time, provider, symbol, requested_start_date, requested_end_date,
      mode, cache_status, upstream_request_count, status, rate_limit_status,
      response_bytes, response_hash, retry_decision, retry_after_until, new_symbol
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      entry.requestTime, TIINGO_PROVIDER_ID, entry.symbol, entry.startDate, entry.endDate,
      entry.mode, entry.cacheStatus, entry.upstreamRequestCount, entry.status,
      entry.rateLimitStatus || null, entry.responseBytes || 0, entry.responseHash || null,
      entry.retryDecision, entry.retryAfterUntil || null, entry.newSymbol ? 1 : 0
    ]));
  }

  function recordCacheUse(request, status) {
    writeLedger({
      requestTime: currentTime().toISOString(), symbol: request.symbol,
      startDate: request.startDate, endDate: request.endDate, mode: request.cacheMode,
      cacheStatus: status, upstreamRequestCount: 0, status: 'cache-served',
      retryDecision: 'not-needed', newSymbol: false
    });
  }

  function serializeUpstream(work) {
    const result = upstreamQueue.catch(() => {}).then(work);
    upstreamQueue = result.catch(() => {});
    return result;
  }

  function persistSuccess({ request, interval, rows, retrievedAt, responseHash, responseBytes, statusMetadata, acquisitionId, newSymbol }) {
    const existing = new Map(queryAll('SELECT session_date, row_hash FROM tiingo_cache_bars WHERE symbol = ? AND session_date BETWEEN ? AND ?', [request.symbol, interval.startDate, interval.endDate])
      .map(row => [row.session_date, row.row_hash]));
    const changes = { added: 0, changed: 0, unchanged: 0, removed: 0 };
    for (const row of rows) {
      if (!existing.has(row.sessionDate)) changes.added += 1;
      else if (existing.get(row.sessionDate) === row.rowHash) changes.unchanged += 1;
      else changes.changed += 1;
      existing.delete(row.sessionDate);
    }
    changes.removed = existing.size;
    write(() => {
      runSQL(`INSERT INTO tiingo_cache_acquisitions (
        id, provider, symbol, requested_start_date, requested_end_date, retrieved_at,
        adapter_version, response_hash, response_bytes, response_row_count,
        sanitized_status_json, change_summary_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        acquisitionId, TIINGO_PROVIDER_ID, request.symbol, interval.startDate, interval.endDate,
        retrievedAt, TIINGO_CACHE_ADAPTER_VERSION, responseHash, responseBytes, rows.length,
        JSON.stringify(statusMetadata), JSON.stringify(changes)
      ]);
      runSQL('DELETE FROM tiingo_cache_bars WHERE symbol = ? AND session_date BETWEEN ? AND ?', [request.symbol, interval.startDate, interval.endDate]);
      for (const row of rows) {
        runSQL(`INSERT OR REPLACE INTO tiingo_cache_bars (
          symbol, session_date, raw_open, raw_high, raw_low, raw_close, raw_volume,
          adjusted_open, adjusted_high, adjusted_low, adjusted_close, adjusted_volume,
          split_factor, dividend_cash, retrieved_at, adapter_version, response_hash,
          acquisition_id, row_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
          row.symbol, row.sessionDate, row.open, row.high, row.low, row.close, row.volume,
          row.adjOpen, row.adjHigh, row.adjLow, row.adjClose, row.adjVolume,
          row.splitFactor, row.divCash, row.retrievedAt, row.adapterVersion,
          row.responseHash, row.acquisitionId, row.rowHash
        ]);
      }
      runSQL(`INSERT INTO tiingo_request_ledger (
        request_time, provider, symbol, requested_start_date, requested_end_date,
        mode, cache_status, upstream_request_count, status, rate_limit_status,
        response_bytes, response_hash, retry_decision, retry_after_until, new_symbol
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'success', NULL, ?, ?, 'not-needed', NULL, ?)`, [
        retrievedAt, TIINGO_PROVIDER_ID, request.symbol, interval.startDate, interval.endDate,
        request.cacheMode, 'network-miss', responseBytes, responseHash, newSymbol ? 1 : 0
      ]);
    });
    return { id: acquisitionId, interval, retrievedAt, responseHash, responseBytes, rowCount: rows.length, changes, status: statusMetadata };
  }

  async function upstreamRequest(request, interval) {
    const decision = budgetDecision({ calls: 1, symbol: request.symbol });
    if (!decision.allowed) {
      throw new MarketDataProviderError(429, 'TIINGO_LOCAL_BUDGET_EXHAUSTED', 'The app-local Tiingo safety budget blocks this request', {
        provider: TIINGO_PROVIDER_ID,
        reasons: decision.reasons,
        rateLimitHoldUntil: decision.budget.rateLimitHoldUntil
      });
    }
    const token = secret();
    if (!token) {
      throw new MarketDataProviderError(503, 'MARKET_DATA_PROVIDER_NOT_CONFIGURED', 'Tiingo network access is unavailable because TIINGO_API_KEY is not configured');
    }
    const requestTime = currentTime();
    const query = new URLSearchParams({ startDate: interval.startDate, endDate: interval.endDate });
    const url = `${TIINGO_EOD_BASE_URL}/${encodeURIComponent(request.symbol)}/prices?${query}`;
    let response;
    try {
      response = await fetchImpl(url, { headers: { Authorization: `Token ${token}`, Accept: 'application/json' } });
    } catch {
      writeLedger({
        requestTime: requestTime.toISOString(), symbol: request.symbol, startDate: interval.startDate, endDate: interval.endDate,
        mode: request.cacheMode, cacheStatus: 'network-miss', upstreamRequestCount: 1, status: 'network-error',
        retryDecision: 'not-retried', newSymbol: decision.newSymbols > 0
      });
      throw new MarketDataProviderError(502, 'TIINGO_NETWORK_REQUEST_FAILED', 'Tiingo could not be reached; existing cached data was preserved', { provider: TIINGO_PROVIDER_ID });
    }
    let rawBody = '';
    try { rawBody = await response.text(); } catch { rawBody = ''; }
    const responseBytes = Buffer.byteLength(rawBody, 'utf8');
    const responseHash = rawBody ? canonicalHash(rawBody) : null;
    if (response.status === 429) {
      const retryAfterUntil = parseRetryAfter(safeHeader(response, 'retry-after'), requestTime);
      writeLedger({
        requestTime: requestTime.toISOString(), symbol: request.symbol, startDate: interval.startDate, endDate: interval.endDate,
        mode: request.cacheMode, cacheStatus: 'network-miss', upstreamRequestCount: 1, status: 'rate-limited',
        rateLimitStatus: 'HTTP 429', responseBytes, responseHash, retryDecision: 'not-retried',
        retryAfterUntil, newSymbol: decision.newSymbols > 0
      });
      throw new MarketDataProviderError(429, 'MARKET_DATA_PROVIDER_RATE_LIMITED', 'Tiingo rate-limited the request; no retry was attempted and cached data remains available', {
        provider: TIINGO_PROVIDER_ID,
        upstreamStatus: 429,
        retryAfterUntil
      });
    }
    if (!response.ok) {
      writeLedger({
        requestTime: requestTime.toISOString(), symbol: request.symbol, startDate: interval.startDate, endDate: interval.endDate,
        mode: request.cacheMode, cacheStatus: 'network-miss', upstreamRequestCount: 1, status: 'upstream-error',
        rateLimitStatus: `HTTP ${response.status}`, responseBytes, responseHash,
        retryDecision: 'not-retried', newSymbol: decision.newSymbols > 0
      });
      throw new MarketDataProviderError(502, 'MARKET_DATA_PROVIDER_REQUEST_FAILED', `Tiingo historical prices request failed with HTTP ${response.status}`, {
        provider: TIINGO_PROVIDER_ID,
        upstreamStatus: response.status
      });
    }
    let parsed;
    try { parsed = JSON.parse(rawBody); } catch {
      writeLedger({
        requestTime: requestTime.toISOString(), symbol: request.symbol, startDate: interval.startDate, endDate: interval.endDate,
        mode: request.cacheMode, cacheStatus: 'network-miss', upstreamRequestCount: 1, status: 'invalid-response',
        responseBytes, responseHash, retryDecision: 'not-retried', newSymbol: decision.newSymbols > 0
      });
      throw new MarketDataProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Tiingo returned invalid JSON; existing cached data was preserved', { provider: TIINGO_PROVIDER_ID });
    }
    if (!Array.isArray(parsed)) {
      writeLedger({
        requestTime: requestTime.toISOString(), symbol: request.symbol, startDate: interval.startDate, endDate: interval.endDate,
        mode: request.cacheMode, cacheStatus: 'network-miss', upstreamRequestCount: 1, status: 'invalid-response',
        responseBytes, responseHash, retryDecision: 'not-retried', newSymbol: decision.newSymbols > 0
      });
      throw new MarketDataProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Tiingo returned an unsupported response shape; existing cached data was preserved', { provider: TIINGO_PROVIDER_ID });
    }
    const retrievedAt = currentTime().toISOString();
    const acquisitionId = `tca_${canonicalHash(`${request.symbol}|${interval.startDate}|${interval.endDate}|${retrievedAt}|${responseHash}`).slice(0, 24)}`;
    let rows;
    try {
      rows = parsed.map(item => normalizedTiingoRow(request.symbol, item, retrievedAt, responseHash, acquisitionId));
    } catch (error) {
      writeLedger({
        requestTime: requestTime.toISOString(), symbol: request.symbol, startDate: interval.startDate, endDate: interval.endDate,
        mode: request.cacheMode, cacheStatus: 'network-miss', upstreamRequestCount: 1, status: 'invalid-response',
        responseBytes, responseHash, retryDecision: 'not-retried', newSymbol: decision.newSymbols > 0
      });
      throw error;
    }
    const statusMetadata = {
      httpStatus: Number(response.status),
      contentType: safeHeader(response, 'content-type'),
      etag: safeHeader(response, 'etag'),
      lastModified: safeHeader(response, 'last-modified')
    };
    return persistSuccess({ request, interval, rows, retrievedAt, responseHash, responseBytes, statusMetadata, acquisitionId, newSymbol: decision.newSymbols > 0 });
  }

  async function acquireInternal(request) {
    const intervals = plannedIntervals(request);
    const cacheWasCovered = uncoveredIntervals(request.startDate, request.endDate, coverageIntervals(request.symbol)).length === 0;
    if (!intervals.length) {
      recordCacheUse(request, cacheWasCovered ? 'cache-hit' : 'cache-partial');
      const rows = readRows(request.symbol, request.startDate, request.endDate);
      return {
        request,
        rows,
        cache: {
          mode: request.cacheMode,
          status: cacheWasCovered ? 'hit' : 'partial',
          upstreamRequestCount: 0,
          networkIntervals: [],
          acquisitions: [],
          coverageIntervals: mergeIntervals(coverageIntervals(request.symbol))
        }
      };
    }
    const acquisitions = [];
    for (const interval of intervals) acquisitions.push(await serializeUpstream(() => upstreamRequest(request, interval)));
    const rows = readRows(request.symbol, request.startDate, request.endDate);
    return {
      request,
      rows,
      cache: {
        mode: request.cacheMode,
        status: cacheWasCovered ? 'revalidated' : 'miss',
        upstreamRequestCount: acquisitions.length,
        networkIntervals: intervals,
        acquisitions,
        coverageIntervals: mergeIntervals(coverageIntervals(request.symbol))
      }
    };
  }

  function acquire(input) {
    const request = normalizeRequest(input);
    const key = `${request.symbol}|${request.startDate}|${request.endDate}|${request.cacheMode}|${request.tailSessions}`;
    if (inflight.has(key)) return inflight.get(key);
    const operation = acquireInternal(request).finally(() => inflight.delete(key));
    inflight.set(key, operation);
    return operation;
  }

  function cacheStatus() {
    const symbols = queryAll(`SELECT symbol FROM tiingo_cache_bars UNION SELECT symbol FROM tiingo_cache_acquisitions ORDER BY symbol`).map(row => row.symbol);
    const uniqueSymbols = [...new Set(symbols)];
    const coverage = uniqueSymbols.map(symbol => {
      const bars = queryOne('SELECT COUNT(*) AS count, MIN(session_date) AS first_date, MAX(session_date) AS last_date, MAX(retrieved_at) AS last_retrieval FROM tiingo_cache_bars WHERE symbol = ?', [symbol]);
      const acquired = mergeIntervals(coverageIntervals(symbol));
      const last = queryOne('SELECT * FROM tiingo_request_ledger WHERE symbol = ? ORDER BY id DESC LIMIT 1', [symbol]);
      return {
        symbol,
        barCount: Number(bars?.count || 0),
        firstSession: bars?.first_date || null,
        lastSession: bars?.last_date || null,
        lastRetrieval: bars?.last_retrieval || null,
        successfullyRequestedCoverage: acquired,
        lastCacheStatus: last?.cache_status || null,
        lastRequestStatus: last?.status || null
      };
    });
    return {
      contract: 'TiingoCacheStatus',
      version: TIINGO_CACHE_CONTRACT_VERSION,
      provider: TIINGO_PROVIDER_ID,
      tier: 'Starter / free tier (user configured)',
      credentialConfigured: Boolean(secret()),
      schedulerEnabled: Boolean(schedulerEnabled),
      schedulerDefault: 'off',
      lastCompletedSession: lastCompletedSession(),
      cacheModes: CACHE_MODES,
      rawAndAdjustedShareOneDownload: true,
      cachedSymbols: coverage,
      budget: budgetStatus()
    };
  }

  function verifyCache(symbolValue = null) {
    const symbol = symbolValue ? String(symbolValue).trim().toUpperCase() : null;
    if (symbol && !SYMBOL_PATTERN.test(symbol)) throw new MarketDataProviderError(400, 'TIINGO_INVALID_SYMBOL', 'symbol must be a valid US ticker');
    const rows = queryAll(`SELECT * FROM tiingo_cache_bars ${symbol ? 'WHERE symbol = ?' : ''} ORDER BY symbol, session_date`, symbol ? [symbol] : []);
    const issues = [];
    const canonical = [];
    for (const raw of rows) {
      const row = rowFromDatabase(raw);
      const hashInput = {
        symbol: row.symbol, sessionDate: row.sessionDate,
        open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume,
        adjOpen: row.adjOpen, adjHigh: row.adjHigh, adjLow: row.adjLow, adjClose: row.adjClose, adjVolume: row.adjVolume,
        splitFactor: row.splitFactor, divCash: row.divCash
      };
      const actual = canonicalHash(hashInput);
      if (actual !== row.rowHash) issues.push({ symbol: row.symbol, sessionDate: row.sessionDate, code: 'ROW_HASH_MISMATCH' });
      canonical.push(hashInput);
    }
    return {
      contract: 'TiingoCacheVerification',
      version: 1,
      symbol,
      valid: issues.length === 0,
      barCount: rows.length,
      contentHash: canonicalHash(canonical),
      issues
    };
  }

  function acquisitionReport({ limit = 500 } = {}) {
    const bounded = Math.min(2_000, Math.max(1, Number(limit) || 500));
    const acquisitions = queryAll('SELECT * FROM tiingo_cache_acquisitions ORDER BY retrieved_at DESC LIMIT ?', [bounded]).map(row => ({
      id: row.id,
      provider: row.provider,
      symbol: row.symbol,
      requestedRange: { startDate: row.requested_start_date, endDate: row.requested_end_date },
      retrievedAt: row.retrieved_at,
      adapterVersion: Number(row.adapter_version),
      responseHash: row.response_hash,
      responseBytes: Number(row.response_bytes),
      responseRowCount: Number(row.response_row_count),
      sanitizedStatus: parseJson(row.sanitized_status_json, {}),
      changes: parseJson(row.change_summary_json, {})
    }));
    const ledger = queryAll('SELECT * FROM tiingo_request_ledger ORDER BY id DESC LIMIT ?', [bounded]).map(row => ({
      id: Number(row.id),
      requestTime: row.request_time,
      provider: row.provider,
      symbol: row.symbol,
      requestedRange: { startDate: row.requested_start_date, endDate: row.requested_end_date },
      mode: row.mode,
      cacheStatus: row.cache_status,
      upstreamRequestCount: Number(row.upstream_request_count),
      status: row.status,
      rateLimitStatus: row.rate_limit_status || null,
      responseBytes: Number(row.response_bytes),
      responseHash: row.response_hash || null,
      retryDecision: row.retry_decision,
      retryAfterUntil: row.retry_after_until || null,
      newSymbol: Boolean(row.new_symbol)
    }));
    return {
      contract: 'TiingoSanitizedAcquisitionReport',
      version: 1,
      generatedAt: currentTime().toISOString(),
      sanitized: true,
      containsCredentials: false,
      cache: cacheStatus(),
      acquisitions,
      ledger
    };
  }

  return {
    acquire,
    acquisitionReport,
    budgetStatus,
    cacheStatus,
    credentialConfigured: () => Boolean(secret()),
    estimate,
    hasCachedData: () => Boolean(queryOne('SELECT 1 AS value FROM tiingo_cache_acquisitions LIMIT 1')),
    lastCompletedSession,
    verifyCache
  };
}

module.exports = {
  CACHE_MODES,
  LOCAL_LIMITS,
  TIINGO_CACHE_ADAPTER_VERSION,
  TIINGO_CACHE_CONTRACT_VERSION,
  TIINGO_EOD_BASE_URL,
  TIINGO_PROVIDER_ID,
  addDays,
  createTiingoCacheService,
  mergeIntervals,
  normalizeMode,
  parseRetryAfter,
  uncoveredIntervals
};
