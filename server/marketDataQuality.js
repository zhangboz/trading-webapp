'use strict';

const {
  AUDITED_YEAR_RANGE,
  CALENDAR_ID,
  CALENDAR_VERSION,
  TIMEZONE,
  dateInTimeZone,
  expectedTimestamps,
  sessionForDate,
  sessionsBetween
} = require('./marketSessionCalendar');

const QUALITY_CONTRACT_VERSION = 1;
const MAX_EVIDENCE_ITEMS = 50;

function issue(severity, code, message, evidence = {}) {
  return { severity, code, message, evidence };
}

function sameValues(left, right) {
  return ['open', 'high', 'low', 'close', 'volume', 'source'].every(field => left[field] === right[field]);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateMarketDataQuality({
  bars,
  symbol,
  timeframe,
  requestedStartDate,
  requestedEndDate,
  startDate,
  endDate,
  timezone = TIMEZONE,
  session = 'us-equities-core',
  adjustmentStatus,
  parseIssues = []
}) {
  if (!Array.isArray(bars)) throw new TypeError('Market-data quality input bars must be an array');
  const errors = parseIssues.filter(item => item.severity !== 'warning').map(item => ({ ...item, severity: 'error' }));
  const warnings = parseIssues.filter(item => item.severity === 'warning');
  const expectedSymbol = String(symbol || '').trim().toUpperCase();
  const expectedTimeframe = String(timeframe || '').trim().toLowerCase();
  const rangeStartDate = requestedStartDate || startDate || null;
  const rangeEndDate = requestedEndDate || endDate || null;
  const allowedAdjustment = new Set(['raw', 'provider-adjusted', 'demo']);
  if (bars.length === 0) {
    errors.push(issue(
      'error',
      'EMPTY_DATASET',
      'A dataset must contain at least one observed market-data bar.',
      { observedBars: 0 }
    ));
  }
  if (!allowedAdjustment.has(adjustmentStatus)) {
    errors.push(issue('error', 'ADJUSTMENT_STATUS_REQUIRED', 'Adjustment status must explicitly be raw, provider-adjusted, or demo.', { observed: adjustmentStatus ?? null }));
  }
  if (timezone !== TIMEZONE || session !== CALENDAR_ID) {
    errors.push(issue('error', 'UNSUPPORTED_SESSION_ASSUMPTION', 'US-equity datasets must use the pinned core-session calendar and America/New_York timezone.', { timezone, session }));
  }
  if (!['1d', '1m'].includes(expectedTimeframe)) {
    errors.push(issue('error', 'UNSUPPORTED_TIMEFRAME', 'Quality validation supports explicit 1d or 1m bars.', { timeframe: expectedTimeframe }));
  }

  const byIdentity = new Map();
  let previousTimestamp = null;
  let previousClose = null;
  const suspiciousJumps = [];
  const observedBySession = new Map();
  const acceptedTimestamps = new Set();

  bars.forEach((bar, index) => {
    const row = index + 1;
    if (!bar || typeof bar !== 'object' || Array.isArray(bar)) {
      errors.push(issue('error', 'INVALID_BAR_OBJECT', 'Every bar must be an object.', { row }));
      return;
    }
    if (bar.contract !== 'MarketBar' || Number(bar.version) !== 1) {
      errors.push(issue('error', 'INVALID_MARKET_BAR_CONTRACT', 'Every bar must use MarketBar contract version 1.', { row, contract: bar.contract, version: bar.version }));
    }
    if (bar.symbol !== expectedSymbol) {
      errors.push(issue('error', 'SYMBOL_MISMATCH', 'A dataset cannot mix symbols.', { row, expected: expectedSymbol, observed: bar.symbol }));
    }
    if (bar.timeframe !== expectedTimeframe) {
      errors.push(issue('error', 'TIMEFRAME_MISMATCH', 'A dataset cannot mix or relabel timeframes.', { row, expected: expectedTimeframe, observed: bar.timeframe }));
    }
    if (!bar.source || typeof bar.source !== 'string') {
      errors.push(issue('error', 'SOURCE_REQUIRED', 'Every bar must identify its source.', { row }));
    }
    if (!bar.provenance || typeof bar.provenance !== 'object' || Array.isArray(bar.provenance)) {
      errors.push(issue('error', 'PROVENANCE_REQUIRED', 'Every bar must include structured provenance.', { row }));
    }
    const timestamp = String(bar.timestamp || '');
    const instant = new Date(timestamp);
    if (!timestamp || !Number.isFinite(instant.getTime()) || instant.toISOString() !== timestamp) {
      errors.push(issue('error', 'INVALID_TIMESTAMP', 'Bar timestamps must be canonical ISO-8601 instants.', { row, timestamp }));
      return;
    }
    if (previousTimestamp && timestamp <= previousTimestamp) {
      errors.push(issue('error', 'NON_MONOTONIC_TIMESTAMPS', 'Bar timestamps must be strictly increasing.', { row, previousTimestamp, timestamp }));
    }
    previousTimestamp = timestamp;

    const numeric = ['open', 'high', 'low', 'close', 'volume'];
    const invalidFields = numeric.filter(field => !finiteNumber(bar[field]));
    if (invalidFields.length) {
      errors.push(issue('error', 'NON_FINITE_OHLCV', 'OHLCV fields must be finite numbers.', { row, fields: invalidFields }));
      return;
    }
    if (bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0) {
      errors.push(issue('error', 'NON_POSITIVE_PRICE', 'Open, high, low, and close must be positive.', { row, open: bar.open, high: bar.high, low: bar.low, close: bar.close }));
    }
    if (bar.volume < 0) errors.push(issue('error', 'NEGATIVE_VOLUME', 'Volume must not be negative.', { row, volume: bar.volume }));
    if (bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close) || bar.high < bar.low) {
      errors.push(issue('error', 'INVALID_OHLC_RELATIONSHIP', 'High and low must contain open and close, and high must not be below low.', { row, open: bar.open, high: bar.high, low: bar.low, close: bar.close }));
    }

    const identity = `${bar.symbol}|${bar.timeframe}|${timestamp}`;
    if (byIdentity.has(identity)) {
      const first = byIdentity.get(identity);
      errors.push(issue('error', sameValues(first.bar, bar) ? 'DUPLICATE_BAR_IDENTITY' : 'CONFLICTING_BAR_IDENTITY', sameValues(first.bar, bar)
        ? 'The same bar identity appears more than once.'
        : 'The same bar identity has conflicting OHLCV values.', { firstRow: first.row, row, identity }));
    } else {
      byIdentity.set(identity, { bar, row });
      acceptedTimestamps.add(timestamp);
    }

    const sessionDate = expectedTimeframe === '1d' ? timestamp.slice(0, 10) : dateInTimeZone(timestamp, timezone);
    const marketSession = sessionForDate(sessionDate);
    if (!marketSession.isOpen) {
      errors.push(issue('error', 'BAR_OUTSIDE_TRADING_SESSION', 'A bar falls on a closed-market date.', { row, timestamp, sessionDate, closureType: marketSession.closureType, reason: marketSession.reason }));
    } else if (expectedTimeframe === '1d') {
      if (timestamp !== `${sessionDate}T00:00:00.000Z`) {
        errors.push(issue('error', 'DAILY_TIMESTAMP_NOT_SESSION_DATE_ANCHOR', 'Daily bars must use the documented midnight-UTC session-date anchor and must not masquerade as intraday bars.', { row, timestamp, expected: `${sessionDate}T00:00:00.000Z` }));
      }
    } else if (expectedTimeframe === '1m') {
      const millisecond = instant.getUTCMilliseconds();
      if (instant.getUTCSeconds() !== 0 || millisecond !== 0 || timestamp < marketSession.openTimestamp || timestamp >= marketSession.closeTimestamp) {
        errors.push(issue('error', 'MINUTE_BAR_SESSION_MISALIGNED', 'Minute bars must start on a whole minute within the regular US-equity core session.', { row, timestamp, openTimestamp: marketSession.openTimestamp, closeTimestamp: marketSession.closeTimestamp }));
      }
    }
    observedBySession.set(sessionDate, (observedBySession.get(sessionDate) || 0) + 1);

    if (previousClose != null) {
      const jump = Math.abs(bar.close / previousClose - 1);
      if (jump >= 0.25 && suspiciousJumps.length < MAX_EVIDENCE_ITEMS) suspiciousJumps.push({ row, timestamp, previousClose, close: bar.close, absoluteReturn: jump });
    }
    previousClose = bar.close;
  });

  let sessions = [];
  try {
    sessions = rangeStartDate && rangeEndDate ? sessionsBetween(rangeStartDate, rangeEndDate) : [];
  } catch (error) {
    errors.push(issue('error', 'INVALID_REQUESTED_RANGE', error.message, { requestedStartDate: rangeStartDate, requestedEndDate: rangeEndDate }));
  }
  const openSessions = sessions.filter(item => item.isOpen);
  const closedSessions = sessions.filter(item => !item.isOpen);
  const earlyCloses = openSessions.filter(item => item.earlyClose);
  const expected = [];
  if (['1d', '1m'].includes(expectedTimeframe)) {
    for (const item of openSessions) expected.push(...expectedTimestamps(item, expectedTimeframe));
  }
  const expectedSet = new Set(expected);
  const missing = expected.filter(timestamp => !acceptedTimestamps.has(timestamp));
  const unexpected = [...acceptedTimestamps].filter(timestamp => !expectedSet.has(timestamp));
  const incompleteSessions = openSessions.map(item => {
    const observed = observedBySession.get(item.date) || 0;
    const expectedCount = item.expectedBars?.[expectedTimeframe] || 0;
    return { date: item.date, expectedBars: expectedCount, observedBars: observed, missingBars: Math.max(0, expectedCount - observed), earlyClose: Boolean(item.earlyClose) };
  }).filter(item => item.missingBars > 0);

  if (missing.length) warnings.push(issue('warning', 'DATA_GAPS_DETECTED', 'Expected trading-session bars are missing; no bars were fabricated.', { missingCount: missing.length, sampleTimestamps: missing.slice(0, MAX_EVIDENCE_ITEMS) }));
  if (incompleteSessions.length && expectedTimeframe === '1m') warnings.push(issue('warning', 'INCOMPLETE_MINUTE_SESSIONS', 'One or more minute sessions have fewer observed bars than the exchange calendar expects.', { sessionCount: incompleteSessions.length, sampleSessions: incompleteSessions.slice(0, MAX_EVIDENCE_ITEMS) }));
  if (unexpected.length) errors.push(issue('error', 'UNEXPECTED_SESSION_TIMESTAMPS', 'Observed bars include timestamps outside the requested exchange-session coverage.', { unexpectedCount: unexpected.length, sampleTimestamps: unexpected.slice(0, MAX_EVIDENCE_ITEMS) }));
  if (suspiciousJumps.length) warnings.push(issue('warning', 'SUSPICIOUS_PRICE_JUMPS', 'Large close-to-close jumps require review; they may be real events or unlabelled corporate-action effects.', { threshold: 0.25, sample: suspiciousJumps }));
  const years = sessions.map(item => Number(item.date.slice(0, 4)));
  if (years.some(year => year < AUDITED_YEAR_RANGE.start || year > AUDITED_YEAR_RANGE.end)) warnings.push(issue('warning', 'CALENDAR_RANGE_NOT_AUDITED', 'The rule-based calendar was used outside its audited year range.', { auditedYearRange: AUDITED_YEAR_RANGE }));

  const status = errors.length ? 'invalid' : warnings.length ? 'valid-with-warnings' : 'valid';
  return {
    contract: 'MarketDataQualityReport',
    version: QUALITY_CONTRACT_VERSION,
    status,
    valid: errors.length === 0,
    identity: { symbol: expectedSymbol, timeframe: expectedTimeframe },
    assumptions: {
      timezone,
      session,
      calendarId: CALENDAR_ID,
      calendarVersion: CALENDAR_VERSION,
      adjustmentStatus
    },
    range: {
      requestedStartDate: rangeStartDate,
      requestedEndDate: rangeEndDate,
      firstObservedTimestamp: bars[0]?.timestamp || null,
      lastObservedTimestamp: bars.at(-1)?.timestamp || null
    },
    coverage: {
      observedBars: bars.length,
      expectedBars: expected.length,
      missingBars: missing.length,
      unexpectedBars: unexpected.length,
      coverageRatio: expected.length ? Math.max(0, (expected.length - missing.length) / expected.length) : null,
      expectedSessions: openSessions.length,
      observedSessions: new Set([...observedBySession.keys()].filter(date => sessionForDate(date).isOpen)).size,
      closedMarketDays: closedSessions.length,
      closedMarketPeriods: closedSessions.slice(0, MAX_EVIDENCE_ITEMS).map(item => ({ date: item.date, closureType: item.closureType, reason: item.reason })),
      earlyCloseSessions: earlyCloses.map(item => ({ date: item.date, expectedBars: item.expectedBars[expectedTimeframe] })),
      incompleteSessionCount: incompleteSessions.length,
      incompleteSessions: incompleteSessions.slice(0, MAX_EVIDENCE_ITEMS)
    },
    errors,
    warnings
  };
}

module.exports = {
  QUALITY_CONTRACT_VERSION,
  validateMarketDataQuality
};
