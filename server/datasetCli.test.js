'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { dailyCsvFixture, invalidCsvFixture, minuteCsvFixture } = require('./marketDataTestFixtures');
const { parseCommand } = require('./dataset-cli');

test('dataset CLI parser exposes the agent-facing workflow', () => {
  assert.deepEqual(parseCommand(['quality', '--dataset-id', 'ds_1']), {
    command: 'quality', values: { 'dataset-id': 'ds_1' }
  });
  assert.throws(() => parseCommand(['delete']), /Command must be one of/);
});

test('dataset CLI previews, imports, lists, inspects, snapshots, verifies, and diagnoses daily and minute CSV data', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dataset-cli-'));
  const databasePath = path.join(directory, 'test.db');
  const dailyPath = path.join(directory, 'daily.csv');
  const minutePath = path.join(directory, 'minute.csv');
  const invalidPath = path.join(directory, 'invalid.csv');
  fs.writeFileSync(dailyPath, dailyCsvFixture());
  fs.writeFileSync(minutePath, minuteCsvFixture());
  fs.writeFileSync(invalidPath, invalidCsvFixture());
  const script = path.join(__dirname, 'dataset-cli.js');
  const invoke = (args, expectedStatus = 0) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, TRADING_DB_PATH: databasePath },
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 20 * 1024 * 1024
    });
    assert.equal(result.status, expectedStatus, `${args.join(' ')}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };

  try {
    const capabilities = invoke(['capabilities']);
    assert.equal(capabilities.data.capabilities.contract, 'MarketDataProviderCapabilityManifest');
    const preview = invoke([
      'preview', '--provider', 'csv-import', '--symbol', 'TEST', '--timeframe', '1d',
      '--from', '2025-01-06', '--to', '2025-01-10', '--adjustment-status', 'raw', '--csv-file', dailyPath
    ]).data.preview;
    assert.equal(preview.canPersist, true);
    assert.equal(preview.quality.coverage.missingBars, 0);
    const dataset = invoke(['import', '--preview-id', preview.id, '--name', 'CLI daily fixture']).data.dataset;
    assert.equal(dataset.provider.kind, 'csv');
    assert.equal(dataset.currentSnapshot.hash.length, 64);
    const listed = invoke(['list', '--provider-kind', 'csv']).data.datasets;
    assert.equal(listed.some(item => item.id === dataset.id), true);
    const details = invoke(['details', '--dataset-id', dataset.id]).data.dataset;
    assert.equal(details.revisions.length, 1);
    const quality = invoke(['quality', '--dataset-id', dataset.id]).data.quality;
    assert.equal(quality.report.valid, true);
    const snapshot = invoke(['snapshot-create', '--dataset-id', dataset.id]).data.snapshot;
    const verification = invoke(['snapshot-verify', '--dataset-id', dataset.id, '--snapshot-id', snapshot.id]).data.verification;
    assert.equal(verification.matches, true);

    const minute = invoke([
      'ingest', '--provider', 'csv-import', '--symbol', 'TEST', '--timeframe', '1m',
      '--from', '2025-03-10', '--to', '2025-03-10', '--adjustment-status', 'raw',
      '--csv-file', minutePath, '--name', 'CLI minute fixture'
    ]).data.dataset;
    assert.equal(minute.timeframe, '1m');
    assert.equal(minute.coverage.expectedBars, 390);
    assert.equal(minute.coverage.missingBars, 0);

    const invalid = invoke([
      'preview', '--provider', 'csv-import', '--symbol', 'TEST', '--timeframe', '1m',
      '--from', '2025-03-10', '--to', '2025-03-10', '--adjustment-status', 'raw', '--csv-file', invalidPath
    ], 2).data.preview;
    assert.equal(invalid.canPersist, false);
    assert.equal(invalid.id, null);
    assert.equal(invalid.quality.errors.some(item => ['DUPLICATE_BAR_IDENTITY', 'CONFLICTING_BAR_IDENTITY', 'BAR_TIMESTAMP_NOT_MONOTONIC'].includes(item.code)), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
