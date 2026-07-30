'use strict';

const { expectedTimestamps, sessionForDate } = require('./marketSessionCalendar');

function dailyCsvFixture({ symbol = 'TEST', startPrice = 100 } = {}) {
  const dates = ['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-10'];
  const rows = dates.map((date, index) => {
    const open = startPrice + index;
    const close = open + (index % 2 ? -0.25 : 0.5);
    return [date, symbol, open, Math.max(open, close) + 1, Math.min(open, close) - 1, close, 1000 + index].join(',');
  });
  return ['date,symbol,open,high,low,close,volume', ...rows].join('\n');
}

function minuteCsvFixture({ symbol = 'TEST', date = '2025-03-10', startPrice = 100 } = {}) {
  const timestamps = expectedTimestamps(sessionForDate(date), '1m');
  const rows = timestamps.map((timestamp, index) => {
    const open = startPrice + index * 0.001;
    const close = open + (index % 2 ? -0.0005 : 0.0005);
    return [timestamp, symbol, open.toFixed(4), (Math.max(open, close) + 0.01).toFixed(4), (Math.min(open, close) - 0.01).toFixed(4), close.toFixed(4), 100 + index].join(',');
  });
  return ['timestamp,symbol,open,high,low,close,volume', ...rows].join('\n');
}

function invalidCsvFixture() {
  return [
    'timestamp,symbol,open,high,low,close,volume',
    '2025-03-10T13:30:00.000Z,TEST,100,101,99,100.5,100',
    '2025-03-10T13:30:00.000Z,TEST,100,102,99,101.5,100',
    '2025-03-10T13:29:00.000Z,TEST,100,101,99,100.5,100',
    '2025-03-10T13:31:00.000Z,OTHER,100,99,101,100.5,-1'
  ].join('\n');
}

module.exports = { dailyCsvFixture, invalidCsvFixture, minuteCsvFixture };
