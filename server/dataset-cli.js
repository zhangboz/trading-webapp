'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ServiceError } = require('./backtestService');

const COMMANDS = new Set([
  'capabilities', 'preview', 'import', 'ingest', 'list', 'status', 'details',
  'quality', 'snapshots', 'snapshot-create', 'snapshot-verify',
  'refresh-preview', 'refresh',
  'tiingo-cache-status', 'tiingo-budget-status', 'tiingo-estimate',
  'tiingo-ingest', 'tiingo-cache-only', 'tiingo-refresh-tail',
  'tiingo-force-revalidate', 'tiingo-cache-list', 'tiingo-cache-verify',
  'tiingo-report'
]);

function parseFlags(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith('--')) throw new Error(`Unexpected argument: ${flag}`);
    const key = flag.slice(2);
    const value = argv[index + 1];
    if (value == null || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    values[key] = value;
    index += 1;
  }
  return values;
}

function parseCommand(argv) {
  const command = argv[0];
  if (!COMMANDS.has(command)) throw new Error(`Command must be one of: ${[...COMMANDS].join(', ')}`);
  return { command, values: parseFlags(argv.slice(1)) };
}

function requireOnly(values, allowed) {
  const unknown = Object.keys(values).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`Unknown option(s): ${unknown.map(key => `--${key}`).join(', ')}`);
}

function booleanValue(value, fallback = false) {
  if (value == null) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('Boolean options must be true or false');
}

function providerInput(values) {
  const input = {
    symbol: values.symbol,
    timeframe: values.timeframe,
    startDate: values.from,
    endDate: values.to,
    adjustmentStatus: values['adjustment-status'],
    timezone: 'America/New_York',
    session: 'us-equities-core'
  };
  if (values.mode || values['cache-mode']) input.cacheMode = values.mode || values['cache-mode'];
  if (values['tail-sessions']) input.tailSessions = values['tail-sessions'];
  if (values['csv-file']) input.csvText = fs.readFileSync(path.resolve(values['csv-file']), 'utf8');
  if (values['provenance-manifest']) input.provenanceManifest = JSON.parse(fs.readFileSync(path.resolve(values['provenance-manifest']), 'utf8'));
  return input;
}

function envelope(command, data) {
  return { contract: 'MarketDatasetCliResponse', version: 1, command, data };
}

async function main() {
  let serverModule;
  try {
    const { command, values } = parseCommand(process.argv.slice(2));
    serverModule = require('./index');
    await serverModule.initDB({ silent: true });
    const datasets = serverModule.getMarketDatasetService();
    const tiingo = serverModule.getTiingoCacheService();
    let data;

    if (command === 'capabilities') {
      requireOnly(values, []);
      data = { capabilities: datasets.capabilities() };
    } else if (command === 'preview') {
      requireOnly(values, ['provider', 'symbol', 'timeframe', 'from', 'to', 'adjustment-status', 'csv-file', 'provenance-manifest']);
      data = { preview: await datasets.previewDataset(values.provider, providerInput(values)) };
      if (!data.preview.canPersist) process.exitCode = 2;
    } else if (command === 'import') {
      requireOnly(values, ['preview-id', 'name']);
      data = { dataset: datasets.persistPreview(values['preview-id'], { name: values.name || null }) };
    } else if (command === 'ingest') {
      requireOnly(values, ['provider', 'symbol', 'timeframe', 'from', 'to', 'adjustment-status', 'csv-file', 'provenance-manifest', 'name']);
      const preview = await datasets.previewDataset(values.provider, providerInput(values));
      if (!preview.canPersist) {
        throw new ServiceError(422, 'DATASET_QUALITY_REJECTED', 'Dataset quality validation rejected the ingestion', preview.quality.errors);
      }
      data = { preview, dataset: datasets.persistPreview(preview.id, { name: values.name || null }) };
    } else if (command === 'list') {
      requireOnly(values, ['limit', 'provider-kind', 'symbol', 'timeframe']);
      data = { datasets: datasets.listDatasets({
        limit: values.limit,
        providerKind: values['provider-kind'] || null,
        symbol: values.symbol || null,
        timeframe: values.timeframe || null
      }) };
    } else if (command === 'status' || command === 'details') {
      requireOnly(values, ['dataset-id', 'revisions']);
      data = { dataset: datasets.getDataset(values['dataset-id'], {
        includeRevisions: command === 'details' || booleanValue(values.revisions)
      }) };
    } else if (command === 'quality') {
      requireOnly(values, ['dataset-id', 'revision-id']);
      data = { quality: datasets.getQualityReport(values['dataset-id'], { revisionId: values['revision-id'] || null }) };
    } else if (command === 'snapshots') {
      requireOnly(values, ['dataset-id']);
      data = { snapshots: datasets.listSnapshots(values['dataset-id']) };
    } else if (command === 'snapshot-create') {
      requireOnly(values, ['dataset-id']);
      data = datasets.createSnapshot(values['dataset-id']);
    } else if (command === 'snapshot-verify') {
      requireOnly(values, ['dataset-id', 'snapshot-id']);
      data = { verification: datasets.verifySnapshot(values['dataset-id'], values['snapshot-id'] || null) };
    } else if (command === 'refresh-preview') {
      requireOnly(values, ['dataset-id', 'from', 'to', 'adjustment-status', 'csv-file', 'provenance-manifest']);
      data = await datasets.previewRefresh(values['dataset-id'], providerInput(values));
      if (!data.preview.canPersist) process.exitCode = 2;
    } else if (command === 'refresh') {
      requireOnly(values, ['dataset-id', 'preview-id', 'name']);
      data = { dataset: datasets.refreshDataset(values['dataset-id'], values['preview-id'], { name: values.name || null }) };
    } else if (command === 'tiingo-cache-status') {
      requireOnly(values, []);
      data = { status: tiingo.cacheStatus() };
    } else if (command === 'tiingo-budget-status') {
      requireOnly(values, []);
      data = { budget: tiingo.budgetStatus() };
    } else if (command === 'tiingo-cache-list') {
      requireOnly(values, []);
      const status = tiingo.cacheStatus();
      data = { symbols: status.cachedSymbols, lastCompletedSession: status.lastCompletedSession };
    } else if (command === 'tiingo-estimate') {
      requireOnly(values, ['symbol', 'from', 'to', 'mode', 'tail-sessions']);
      data = { estimate: tiingo.estimate(providerInput(values)) };
    } else if (['tiingo-ingest', 'tiingo-cache-only', 'tiingo-refresh-tail', 'tiingo-force-revalidate'].includes(command)) {
      requireOnly(values, ['symbol', 'from', 'to', 'adjustment-status', 'name', 'tail-sessions']);
      const mode = {
        'tiingo-ingest': 'cache-first',
        'tiingo-cache-only': 'cache-only',
        'tiingo-refresh-tail': 'refresh-tail',
        'tiingo-force-revalidate': 'force-revalidate'
      }[command];
      const input = { ...providerInput(values), cacheMode: mode };
      data = { estimate: tiingo.estimate(input), ...(await datasets.syncTiingoDataset({ ...input, name: values.name || null })) };
      if (!data.dataset) process.exitCode = 2;
    } else if (command === 'tiingo-cache-verify') {
      requireOnly(values, ['symbol', 'dataset-id', 'snapshot-id']);
      data = { cache: tiingo.verifyCache(values.symbol || null) };
      if (values['dataset-id']) data.snapshot = datasets.verifySnapshot(values['dataset-id'], values['snapshot-id'] || null);
    } else if (command === 'tiingo-report') {
      requireOnly(values, ['limit']);
      data = { report: tiingo.acquisitionReport({ limit: values.limit }) };
    }

    process.stdout.write(`${JSON.stringify(envelope(command, data))}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      contract: 'CliError',
      version: 1,
      error: {
        code: error.apiCode || 'CLI_INPUT_ERROR',
        message: error.message,
        ...(error.details ? { details: error.details } : {})
      }
    })}\n`);
    process.exitCode = 1;
  } finally {
    await serverModule?.closeDatabase();
  }
}

if (require.main === module) main();

module.exports = { booleanValue, envelope, parseCommand, parseFlags, providerInput };
