'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const moduleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'localDate.js')).href;
const parameterModuleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'strategyParameters.js')).href;
const runIdentityModuleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'runIdentity.js')).href;

test('date input defaults use local calendar fields instead of UTC slicing', async () => {
  const { formatLocalDate, localDateOffset } = await import(moduleUrl);
  const lateLocalTime = new Date(2026, 6, 15, 23, 45, 0);

  assert.equal(formatLocalDate(lateLocalTime), '2026-07-15');
  assert.equal(localDateOffset(-1, lateLocalTime), '2025-07-15');
  assert.equal(localDateOffset(0, lateLocalTime), '2026-07-15');
});

test('strategy schema changes reset parameters and discard renamed or removed keys', async () => {
  const { resetParametersForSchema } = await import(parameterModuleUrl);
  const previous = { oldPeriod: '20', keepButChangedDefault: '99' };
  const next = resetParametersForSchema({
    type: 'object',
    additionalProperties: false,
    properties: {
      newPeriod: { type: 'integer', default: 30 },
      keepButChangedDefault: { type: 'number', default: 5 }
    }
  }, previous);
  assert.deepEqual(next, { newPeriod: '30', keepButChangedDefault: '5' });
  assert.equal(Object.hasOwn(next, 'oldPeriod'), false);
});

test('run identity utilities expose shortened IDs and reproduction relationships', async () => {
  const { reproductionRelationship, shortRunId } = await import(runIdentityModuleUrl);
  const id = 'bt_20260718010203000_abcdef12';
  assert.equal(shortRunId(id), id.slice(-12));
  assert.equal(reproductionRelationship({ executionSettings: { reproducedFrom: id } }), `Reproduction of ${id.slice(-12)}`);
  assert.equal(reproductionRelationship({ executionSettings: {} }), null);
});
