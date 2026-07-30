'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { expectedTimestamps, sessionForDate, sessionsBetween } = require('./marketSessionCalendar');

test('US-equity calendar distinguishes weekends, holidays, exceptional closures, and early closes', () => {
  assert.equal(sessionForDate('2025-01-11').closureType, 'weekend');
  assert.equal(sessionForDate('2025-07-04').closureType, 'holiday');
  assert.equal(sessionForDate('2025-01-09').closureType, 'exceptional-closure');
  const early = sessionForDate('2025-11-28');
  assert.equal(early.isOpen, true);
  assert.equal(early.earlyClose, true);
  assert.equal(early.expectedBars['1m'], 210);
  assert.equal(expectedTimestamps(early, '1m').at(-1), '2025-11-28T17:59:00.000Z');
  assert.equal(sessionsBetween('2025-01-06', '2025-01-10').filter(item => item.isOpen).length, 4);
});

test('core-session timestamps follow America/New_York daylight-saving transitions', () => {
  const before = sessionForDate('2025-03-07');
  const after = sessionForDate('2025-03-10');
  assert.equal(before.openTimestamp, '2025-03-07T14:30:00.000Z');
  assert.equal(before.closeTimestamp, '2025-03-07T21:00:00.000Z');
  assert.equal(after.openTimestamp, '2025-03-10T13:30:00.000Z');
  assert.equal(after.closeTimestamp, '2025-03-10T20:00:00.000Z');
  assert.equal(expectedTimestamps(after, '1m').length, 390);
});
