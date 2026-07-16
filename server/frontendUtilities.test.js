'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const moduleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'localDate.js')).href;

test('date input defaults use local calendar fields instead of UTC slicing', async () => {
  const { formatLocalDate, localDateOffset } = await import(moduleUrl);
  const lateLocalTime = new Date(2026, 6, 15, 23, 45, 0);

  assert.equal(formatLocalDate(lateLocalTime), '2026-07-15');
  assert.equal(localDateOffset(-1, lateLocalTime), '2025-07-15');
  assert.equal(localDateOffset(0, lateLocalTime), '2026-07-15');
});
