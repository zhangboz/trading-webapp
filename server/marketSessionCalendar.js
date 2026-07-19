'use strict';

const CALENDAR_ID = 'us-equities-core';
const CALENDAR_VERSION = 1;
const TIMEZONE = 'America/New_York';
const AUDITED_YEAR_RANGE = Object.freeze({ start: 1990, end: 2035 });

const EXCEPTIONAL_CLOSURES = new Map([
  ['1994-04-27', 'Nixon funeral'],
  ['2001-09-11', 'September 11 market closure'],
  ['2001-09-12', 'September 11 market closure'],
  ['2001-09-13', 'September 11 market closure'],
  ['2001-09-14', 'September 11 market closure'],
  ['2004-06-11', 'Reagan funeral'],
  ['2007-01-02', 'Ford funeral'],
  ['2012-10-29', 'Hurricane Sandy'],
  ['2012-10-30', 'Hurricane Sandy'],
  ['2018-12-05', 'George H. W. Bush funeral'],
  ['2025-01-09', 'Carter funeral']
]);

const PUBLISHED_EARLY_CLOSES = new Set([
  '2024-07-03', '2024-11-29', '2024-12-24',
  '2025-07-03', '2025-11-28', '2025-12-24',
  '2026-11-27', '2026-12-24',
  '2027-11-26',
  '2028-07-03', '2028-11-24'
]);

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function parseDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) throw new TypeError(`Invalid calendar date ${value}`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || isoDate(date) !== value) throw new TypeError(`Invalid calendar date ${value}`);
  return date;
}

function dateWithParts(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day));
}

function nthWeekday(year, month, weekday, nth) {
  const first = dateWithParts(year, month, 1);
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  return isoDate(dateWithParts(year, month, 1 + offset + (nth - 1) * 7));
}

function lastWeekday(year, month, weekday) {
  const last = dateWithParts(year, month + 1, 0);
  const offset = (last.getUTCDay() - weekday + 7) % 7;
  return isoDate(dateWithParts(year, month, last.getUTCDate() - offset));
}

function observedDate(year, month, day, { saturday = 'friday', sunday = 'monday' } = {}) {
  const date = dateWithParts(year, month, day);
  if (date.getUTCDay() === 6 && saturday === 'friday') date.setUTCDate(date.getUTCDate() - 1);
  if (date.getUTCDay() === 0 && sunday === 'monday') date.setUTCDate(date.getUTCDate() + 1);
  return isoDate(date);
}

function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return dateWithParts(year, month, day);
}

function standardHolidays(year) {
  const holidays = new Map();
  const add = (date, name) => holidays.set(date, name);
  add(observedDate(year, 1, 1, { saturday: 'none' }), "New Year's Day");
  add(nthWeekday(year, 1, 1, 3), 'Martin Luther King Jr. Day');
  add(nthWeekday(year, 2, 1, 3), "Washington's Birthday");
  const goodFriday = easterSunday(year);
  goodFriday.setUTCDate(goodFriday.getUTCDate() - 2);
  add(isoDate(goodFriday), 'Good Friday');
  add(lastWeekday(year, 5, 1), 'Memorial Day');
  if (year >= 2022) add(observedDate(year, 6, 19), 'Juneteenth National Independence Day');
  add(observedDate(year, 7, 4), 'Independence Day');
  add(nthWeekday(year, 9, 1, 1), 'Labor Day');
  add(nthWeekday(year, 11, 4, 4), 'Thanksgiving Day');
  add(observedDate(year, 12, 25), 'Christmas Day');
  for (const [date, name] of EXCEPTIONAL_CLOSURES) if (date.startsWith(`${year}-`)) add(date, name);
  return holidays;
}

function timeZoneOffsetMilliseconds(instant, timeZone = TIMEZONE) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = Object.fromEntries(formatter.formatToParts(instant).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return represented - instant.getTime();
}

function zonedWallTimeToUtc(date, hour, minute, timeZone = TIMEZONE) {
  const parsed = parseDate(date);
  const wallClockAsUtc = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate(), hour, minute, 0, 0);
  let candidate = new Date(wallClockAsUtc - timeZoneOffsetMilliseconds(new Date(wallClockAsUtc), timeZone));
  candidate = new Date(wallClockAsUtc - timeZoneOffsetMilliseconds(candidate, timeZone));
  return candidate.toISOString();
}

function dateInTimeZone(timestamp, timeZone = TIMEZONE) {
  const instant = new Date(timestamp);
  if (!Number.isFinite(instant.getTime())) throw new TypeError(`Invalid timestamp ${timestamp}`);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(instant);
  const values = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isPublishedRange(year) {
  return year >= 2024 && year <= 2028;
}

function isRuleBasedEarlyClose(date) {
  const parsed = parseDate(date);
  const year = parsed.getUTCFullYear();
  if (isPublishedRange(year)) return PUBLISHED_EARLY_CLOSES.has(date);
  const month = parsed.getUTCMonth() + 1;
  const day = parsed.getUTCDate();
  if (month === 7 && day === 3) return true;
  if (month === 12 && day === 24) return true;
  const thanksgiving = parseDate(nthWeekday(year, 11, 4, 4));
  thanksgiving.setUTCDate(thanksgiving.getUTCDate() + 1);
  return isoDate(thanksgiving) === date;
}

function sessionForDate(date) {
  const parsed = parseDate(date);
  const year = parsed.getUTCFullYear();
  const weekday = parsed.getUTCDay();
  if (weekday === 0 || weekday === 6) {
    return { date, isOpen: false, closureType: 'weekend', reason: 'Weekend', calendarId: CALENDAR_ID, calendarVersion: CALENDAR_VERSION };
  }
  const holiday = standardHolidays(year).get(date);
  if (holiday) {
    return { date, isOpen: false, closureType: EXCEPTIONAL_CLOSURES.has(date) ? 'exceptional-closure' : 'holiday', reason: holiday, calendarId: CALENDAR_ID, calendarVersion: CALENDAR_VERSION };
  }
  const earlyClose = isRuleBasedEarlyClose(date);
  const closeHour = earlyClose ? 13 : 16;
  return {
    date,
    isOpen: true,
    closureType: null,
    reason: earlyClose ? 'Scheduled early close' : 'Regular core session',
    timezone: TIMEZONE,
    openTimestamp: zonedWallTimeToUtc(date, 9, 30),
    closeTimestamp: zonedWallTimeToUtc(date, closeHour, 0),
    earlyClose,
    expectedBars: { '1d': 1, '1m': earlyClose ? 210 : 390 },
    calendarId: CALENDAR_ID,
    calendarVersion: CALENDAR_VERSION,
    audited: year >= AUDITED_YEAR_RANGE.start && year <= AUDITED_YEAR_RANGE.end
  };
}

function sessionsBetween(startDate, endDate) {
  const start = parseDate(startDate);
  const end = parseDate(endDate);
  if (end < start) throw new RangeError('Calendar end date must not be before start date');
  const sessions = [];
  for (const cursor = new Date(start); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    sessions.push(sessionForDate(isoDate(cursor)));
  }
  return sessions;
}

function expectedTimestamps(session, timeframe) {
  if (!session?.isOpen) return [];
  if (timeframe === '1d') return [`${session.date}T00:00:00.000Z`];
  if (timeframe !== '1m') throw new RangeError(`Unsupported session timeframe ${timeframe}`);
  const start = new Date(session.openTimestamp).getTime();
  return Array.from({ length: session.expectedBars['1m'] }, (_, index) => new Date(start + index * 60_000).toISOString());
}

function capability() {
  return {
    contract: 'ExchangeSessionCalendarCapability',
    version: 1,
    id: CALENDAR_ID,
    calendarVersion: CALENDAR_VERSION,
    market: 'US equities',
    timezone: TIMEZONE,
    coreSession: { open: '09:30', regularClose: '16:00', earlyClose: '13:00' },
    timeframes: ['1d', '1m'],
    auditedYearRange: AUDITED_YEAR_RANGE,
    limitations: [
      'Rule-based holidays are supplemented with known exceptional full-day closures.',
      'Published early closes are pinned for 2024-2028; other years use documented recurring rules.',
      'Core regular sessions only; pre-market and after-hours bars are outside this calendar.'
    ]
  };
}

module.exports = {
  AUDITED_YEAR_RANGE,
  CALENDAR_ID,
  CALENDAR_VERSION,
  TIMEZONE,
  capability,
  dateInTimeZone,
  expectedTimestamps,
  sessionForDate,
  sessionsBetween,
  standardHolidays,
  zonedWallTimeToUtc
};
