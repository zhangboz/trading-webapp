'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const moduleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'localDate.js')).href;
const parameterModuleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'strategyParameters.js')).href;
const runIdentityModuleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'runIdentity.js')).href;
const sourceProvenanceModuleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'sourceProvenance.js')).href;
const chartSeriesModuleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'chartSeries.js')).href;
const appRouteModuleUrl = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'utils', 'appRoute.js')).href;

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

test('saving a compatible strategy schema preserves the user parameter choices', async () => {
  const { reconcileParametersForSchema } = await import(parameterModuleUrl);
  const next = reconcileParametersForSchema({
    type: 'object',
    properties: {
      fastPeriod: { type: 'integer', default: 10 },
      slowPeriod: { type: 'integer', default: 30 },
      newlyAdded: { type: 'number', default: 0.5 }
    }
  }, {
    fastPeriod: '15',
    slowPeriod: '45',
    removedParameter: '999'
  });

  assert.deepEqual(next, {
    fastPeriod: '15',
    slowPeriod: '45',
    newlyAdded: '0.5'
  });
});

test('run identity utilities expose shortened IDs and reproduction relationships', async () => {
  const { reproductionRelationship, shortRunId } = await import(runIdentityModuleUrl);
  const id = 'bt_20260718010203000_abcdef12';
  assert.equal(shortRunId(id), id.slice(-12));
  assert.equal(reproductionRelationship({ executionSettings: { reproducedFrom: id } }), `Reproduction of ${id.slice(-12)}`);
  assert.equal(reproductionRelationship({ executionSettings: {} }), null);
});

test('legacy research records stay unknown unless external provenance is positively declared', async () => {
  const { marketDataSourceKind, sourceBadgeLabel } = await import(sourceProvenanceModuleUrl);

  assert.equal(marketDataSourceKind({ snapshotId: 'legacy-snapshot' }), 'legacy');
  assert.equal(sourceBadgeLabel(marketDataSourceKind({ snapshotId: 'legacy-snapshot' })), 'LEGACY / UNKNOWN');
  assert.equal(marketDataSourceKind({ sources: ['DEMO'] }), 'demo');
  assert.equal(sourceBadgeLabel('demo'), 'SYNTHETIC DEMO');
  assert.equal(marketDataSourceKind({ dataset: { providerKind: 'csv' } }), 'csv');
  assert.equal(marketDataSourceKind({ dataset: { providerKind: 'real-provider' } }), 'real-provider');
  assert.equal(sourceBadgeLabel('real-provider'), 'PUBLIC EXTERNAL / REAL HISTORICAL');
  assert.equal(sourceBadgeLabel('unfamiliar-provider-kind'), 'LEGACY / UNKNOWN');
});

test('strategy and experiment dataset dropdowns use the centralized provenance label utility', () => {
  for (const file of ['StrategyEditor.jsx', 'ExperimentLab.jsx']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'client', 'src', 'components', file), 'utf8');
    assert.match(source, /sourceBadgeLabel\(item\.provider\.kind\)/);
    assert.equal(source.includes('[REAL PROVIDER]'), false);
  }
});

test('large chart histories are bounded without losing endpoints or extrema', async () => {
  const { downsampleSeries, seriesBounds } = await import(chartSeriesModuleUrl);
  const values = Array.from({ length: 250_000 }, (_, index) => 100 + Math.sin(index / 100));
  values[123_456] = -500;
  values[200_000] = 900;

  const points = downsampleSeries(values, 1200);
  assert.ok(points.length <= 1200);
  assert.deepEqual(points[0], { index: 0, value: values[0] });
  assert.deepEqual(points.at(-1), { index: values.length - 1, value: values.at(-1) });
  assert.deepEqual(seriesBounds(points), { minimum: -500, maximum: 900 });
});

test('experiment deep links preserve named-universe context and remain backward compatible', async () => {
  const { buildAppHash, parseAppRoute } = await import(appRouteModuleUrl);
  const hash = buildAppHash({
    page: 'experiments',
    experimentId: 'exp_panel',
    strategyId: 'sma-crossover',
    version: 4,
    universeId: 'cross-asset-etf-core-v1',
    universeSnapshotId: 'usnap_123',
    workflowStep: 'robustness'
  });
  assert.equal(
    hash,
    '#/experiments/exp_panel?strategy=sma-crossover&version=4&universe=cross-asset-etf-core-v1&universeSnapshot=usnap_123&step=robustness'
  );
  assert.deepEqual(parseAppRoute(hash), {
    page: 'experiments',
    experimentId: 'exp_panel',
    strategyId: 'sma-crossover',
    version: '4',
    universeId: 'cross-asset-etf-core-v1',
    universeSnapshotId: 'usnap_123',
    workflowStep: 'robustness'
  });
  assert.deepEqual(parseAppRoute('#/experiments?dataset=ds_spy&snapshot=mds_spy'), {
    page: 'experiments',
    datasetId: 'ds_spy',
    snapshotId: 'mds_spy'
  });
});
