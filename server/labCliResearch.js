'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { capabilityManifest } = require('./strategyRegistry');

const TERMINAL_EXPERIMENT_STATES = new Set(['completed', 'failed', 'cancelled']);

function cliError(message, code, details = null, desiredExitCode = 1) {
  const error = new Error(message);
  error.apiCode = code;
  if (details != null) error.details = details;
  error.desiredExitCode = desiredExitCode;
  return error;
}

function appHash(page, id = null, context = {}) {
  const pathPart = id == null
    ? page
    : `${page}/${encodeURIComponent(String(id))}`;
  const query = new URLSearchParams();
  const fields = [
    ['strategy', context.strategyId],
    ['version', context.strategyVersion],
    ['dataset', context.datasetId],
    ['snapshot', context.snapshotId],
    ['universe', context.universeId],
    ['universeSnapshot', context.universeSnapshotId],
    ['fromRun', context.fromRun],
    ['experiment', context.experimentId],
    ['step', context.workflowStep]
  ];
  for (const [name, value] of fields) {
    if (value != null && value !== '') query.set(name, String(value));
  }
  return `#/${pathPart}${query.size ? `?${query}` : ''}`;
}

function sourceClassification(providerKind, sources = []) {
  const normalized = String(providerKind || '').toLowerCase();
  const normalizedSources = sources.map(item => String(item).trim().toLowerCase());
  if (normalized === 'real-provider' || normalized === 'public-external'
    || normalizedSources.some(item => item.includes('tiingo'))) {
    return {
      category: 'real-historical',
      label: 'Real historical provider data',
      synthetic: false
    };
  }
  if (normalized === 'csv' || normalizedSources.some(item => item.includes('csv'))) {
    return {
      category: 'user-supplied',
      label: 'User-supplied CSV data (real or synthetic status unverified)',
      synthetic: null
    };
  }
  if (normalized === 'demo' || normalizedSources.includes('demo')) {
    return {
      category: 'synthetic-demo',
      label: 'Synthetic deterministic demo data',
      synthetic: true
    };
  }
  return {
    category: 'legacy-or-unknown',
    label: 'Legacy or unclassified data',
    synthetic: null
  };
}

function sourceFilterMatches(dataset, requested) {
  if (!requested) return true;
  const value = String(requested).trim().toLowerCase();
  const kind = String(dataset.provider?.kind || '').toLowerCase();
  const id = String(dataset.provider?.id || '').toLowerCase();
  if (['tiingo', 'external', 'real', 'real-provider'].includes(value)) {
    return id === 'tiingo-eod' || kind === 'real-provider' || kind === 'public-external';
  }
  if (['demo', 'synthetic', 'synthetic-demo'].includes(value)) {
    return kind === 'demo' || id === 'deterministic-demo';
  }
  if (['csv', 'user-supplied'].includes(value)) {
    return kind === 'csv' || id === 'csv-import';
  }
  return value === kind || value === id;
}

function readyDataset(dataset) {
  return dataset?.state === 'ready'
    && Boolean(dataset.currentSnapshot?.id)
    && Boolean(dataset.currentSnapshot?.hash);
}

function datasetCandidate(dataset) {
  return {
    datasetId: dataset.id,
    name: dataset.name,
    state: dataset.state,
    symbol: dataset.symbol,
    timeframe: dataset.timeframe,
    provider: dataset.provider,
    provenance: sourceClassification(dataset.provider?.kind),
    snapshotId: dataset.currentSnapshot?.id || null,
    snapshotHash: dataset.currentSnapshot?.hash || null,
    appHash: appHash('datasets', dataset.id)
  };
}

function ensureSelectorMatches(dataset, values) {
  const mismatches = [];
  if (values.symbol && String(dataset.symbol).toUpperCase() !== String(values.symbol).toUpperCase()) {
    mismatches.push({ field: 'symbol', requested: values.symbol, resolved: dataset.symbol });
  }
  if (values.timeframe && String(dataset.timeframe).toLowerCase() !== String(values.timeframe).toLowerCase()) {
    mismatches.push({ field: 'timeframe', requested: values.timeframe, resolved: dataset.timeframe });
  }
  if (values['dataset-name']
    && String(dataset.name).trim().toLowerCase() !== String(values['dataset-name']).trim().toLowerCase()) {
    mismatches.push({ field: 'dataset-name', requested: values['dataset-name'], resolved: dataset.name });
  }
  if (values['source-kind'] && !sourceFilterMatches(dataset, values['source-kind'])) {
    mismatches.push({
      field: 'source-kind',
      requested: values['source-kind'],
      resolved: dataset.provider?.kind || dataset.provider?.id || null
    });
  }
  if (mismatches.length) {
    throw cliError(
      'The explicitly selected dataset does not match all supplied selector filters',
      'DATASET_SELECTION_MISMATCH',
      { dataset: datasetCandidate(dataset), mismatches },
      2
    );
  }
}

function resolvedDataset(dataset, snapshot = null) {
  const snapshotId = snapshot?.id || dataset.currentSnapshot?.id || null;
  const snapshotHash = snapshot?.hash || dataset.currentSnapshot?.hash || null;
  return {
    dataset,
    identity: {
      datasetId: dataset.id,
      datasetName: dataset.name,
      symbol: dataset.symbol,
      timeframe: dataset.timeframe,
      providerId: dataset.provider?.id || null,
      providerKind: dataset.provider?.kind || null,
      datasetRevisionId: dataset.currentRevisionId || null,
      snapshotId,
      snapshotHash,
      adjustmentStatus: dataset.adjustmentStatus || snapshot?.dataset?.adjustmentStatus || null,
      requestedRange: dataset.requestedRange || null,
      availableRange: dataset.availableRange || (
        snapshot ? {
          firstTimestamp: snapshot.firstTimestamp,
          lastTimestamp: snapshot.lastTimestamp,
          barCount: snapshot.barCount
        } : null
      ),
      quality: dataset.quality || null,
      provenance: sourceClassification(dataset.provider?.kind, snapshot?.sources || [])
    },
    appHash: appHash('datasets', dataset.id)
  };
}

function resolveDatasetSelection(values, { datasets, backtests }) {
  if (values['snapshot-id']) {
    const snapshot = backtests.getMarketDataSnapshot(values['snapshot-id']);
    const dataset = datasets.datasetForSnapshot(values['snapshot-id']);
    if (!dataset) {
      throw cliError(
        `Snapshot ${values['snapshot-id']} is not attached to a managed dataset`,
        'DATASET_FOR_SNAPSHOT_NOT_FOUND',
        {
          snapshotId: snapshot.id,
          snapshotHash: snapshot.hash,
          symbol: snapshot.symbol,
          timeframe: snapshot.timeframe
        },
        2
      );
    }
    if (values['dataset-id'] && values['dataset-id'] !== dataset.id) {
      throw cliError(
        'The supplied dataset and snapshot do not belong together',
        'DATASET_SNAPSHOT_MISMATCH',
        { datasetId: values['dataset-id'], snapshotDatasetId: dataset.id, snapshotId: snapshot.id },
        2
      );
    }
    ensureSelectorMatches(dataset, values);
    return resolvedDataset(dataset, snapshot);
  }

  if (values['dataset-id']) {
    const dataset = datasets.getDataset(values['dataset-id']);
    if (!readyDataset(dataset)) {
      throw cliError(
        `Dataset ${dataset.id} is not ready with an immutable current snapshot`,
        'DATASET_NOT_READY',
        { candidate: datasetCandidate(dataset) },
        2
      );
    }
    ensureSelectorMatches(dataset, values);
    return resolvedDataset(dataset);
  }

  const hasFilter = ['symbol', 'timeframe', 'source-kind', 'dataset-name']
    .some(name => values[name] != null && values[name] !== '');
  if (!hasFilter) {
    throw cliError(
      'Select data with --dataset-id, --snapshot-id, or an exact symbol/timeframe/source filter',
      'DATASET_SELECTION_REQUIRED',
      null,
      2
    );
  }

  const candidates = datasets.listDatasets({
    limit: 200,
    symbol: values.symbol || null,
    timeframe: values.timeframe || null
  }).filter(readyDataset)
    .filter(item => sourceFilterMatches(item, values['source-kind']))
    .filter(item => !values['dataset-name']
      || String(item.name).trim().toLowerCase() === String(values['dataset-name']).trim().toLowerCase());

  if (candidates.length !== 1) {
    throw cliError(
      candidates.length
        ? 'Dataset selection is ambiguous; choose one candidate with --dataset-id'
        : 'No ready dataset matched the supplied selector',
      candidates.length ? 'DATASET_SELECTION_AMBIGUOUS' : 'DATASET_SELECTION_NOT_FOUND',
      { candidates: candidates.map(datasetCandidate) },
      2
    );
  }
  return resolvedDataset(candidates[0]);
}

function resolveStrategySelection(values, backtests) {
  const strategyId = String(values.strategy || '').trim();
  if (!strategyId) {
    throw cliError('--strategy is required', 'STRATEGY_SELECTION_REQUIRED');
  }
  let version = values.version;
  if (version == null || String(version).toLowerCase() === 'latest') {
    const item = backtests.listStrategies().find(candidate => candidate.id === strategyId);
    if (!item) {
      return {
        strategy: backtests.getStrategy(strategyId),
        version: null
      };
    }
    version = item.latestVersion;
  }
  const numericVersion = Number(version);
  if (!Number.isInteger(numericVersion) || numericVersion < 1) {
    throw cliError('--version must be latest or a positive integer', 'INVALID_STRATEGY_VERSION');
  }
  const strategy = backtests.getStrategyVersion(strategyId, numericVersion);
  return {
    strategy,
    identity: {
      strategyId: strategy.id,
      strategyVersion: strategy.version,
      strategyHash: strategy.contentHash,
      astHash: strategy.astHash,
      language: strategy.language,
      languageVersion: strategy.languageVersion
    },
    appHash: appHash('strategies', null, {
      strategyId: strategy.id,
      strategyVersion: strategy.version
    })
  };
}

function readJsonObject(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(String(filePath)), 'utf8');
  } catch (error) {
    throw cliError(`Could not read ${label}: ${error.message}`, 'CLI_FILE_READ_FAILED');
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw cliError(`${label} must contain valid JSON`, 'CLI_INVALID_JSON_FILE');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw cliError(`${label} must contain a JSON object`, 'CLI_INVALID_JSON_FILE');
  }
  return value;
}

function sourceFrom(values) {
  if (values.source != null && values['source-file'] != null) {
    throw cliError('Use either --source or --source-file, not both', 'CLI_CONFLICTING_OPTIONS');
  }
  if (values.source != null) return String(values.source);
  if (values['source-file'] != null) {
    try {
      return fs.readFileSync(path.resolve(String(values['source-file'])), 'utf8');
    } catch (error) {
      throw cliError(`Could not read --source-file: ${error.message}`, 'CLI_FILE_READ_FAILED');
    }
  }
  throw cliError('--source or --source-file is required', 'CLI_REQUIRED_OPTION');
}

function valueForType(raw, definition, label) {
  if (!definition) {
    throw cliError(`Unknown strategy parameter ${label}`, 'UNKNOWN_STRATEGY_PARAMETER', { parameter: label });
  }
  if (definition.type === 'boolean') {
    if (raw === true || raw === false) return raw;
    if (String(raw).toLowerCase() === 'true') return true;
    if (String(raw).toLowerCase() === 'false') return false;
    throw cliError(`${label} must be true or false`, 'INVALID_STRATEGY_PARAMETER');
  }
  if (definition.type === 'integer') {
    const number = Number(raw);
    if (!Number.isInteger(number)) {
      throw cliError(`${label} must be an integer`, 'INVALID_STRATEGY_PARAMETER');
    }
    return number;
  }
  if (definition.type === 'number') {
    const number = Number(raw);
    if (!Number.isFinite(number)) {
      throw cliError(`${label} must be a finite number`, 'INVALID_STRATEGY_PARAMETER');
    }
    return number;
  }
  return String(raw);
}

function parseAssignments(entries = [], schema = {}, delimiter = '=') {
  const properties = schema?.properties || {};
  const result = {};
  for (const entry of entries || []) {
    const text = String(entry);
    const split = text.indexOf(delimiter);
    if (split < 1) {
      throw cliError(`Expected name${delimiter}value, received ${text}`, 'CLI_INVALID_ASSIGNMENT');
    }
    const name = text.slice(0, split).trim();
    const raw = text.slice(split + delimiter.length).trim();
    if (!name || !raw) {
      throw cliError(`Expected name${delimiter}value, received ${text}`, 'CLI_INVALID_ASSIGNMENT');
    }
    if (Object.hasOwn(result, name)) {
      throw cliError(`Parameter ${name} was provided more than once`, 'CLI_DUPLICATE_PARAMETER');
    }
    result[name] = { raw, definition: properties[name] };
  }
  return result;
}

function parametersFrom(values, strategy) {
  if (values.parameters != null && values['parameters-file'] != null) {
    throw cliError('Use either --parameters or --parameters-file, not both', 'CLI_CONFLICTING_OPTIONS');
  }
  let parameters = {};
  if (values.parameters != null) {
    if (!values.parameters || typeof values.parameters !== 'object' || Array.isArray(values.parameters)) {
      throw cliError('--parameters must be a JSON object', 'CLI_INVALID_PARAMETERS');
    }
    parameters = { ...values.parameters };
  } else if (values['parameters-file'] != null) {
    parameters = readJsonObject(values['parameters-file'], '--parameters-file');
  }
  const assignments = parseAssignments(values.set, strategy.parameterSchema);
  for (const [name, item] of Object.entries(assignments)) {
    if (Object.hasOwn(parameters, name)) {
      throw cliError(
        `Parameter ${name} is present in both JSON parameters and --set`,
        'CLI_DUPLICATE_PARAMETER'
      );
    }
    parameters[name] = valueForType(item.raw, item.definition, name);
  }
  return parameters;
}

function gridFrom(values, strategy) {
  const properties = strategy.parameterSchema?.properties || {};
  const assignments = parseAssignments(values.grid, strategy.parameterSchema);
  const grid = {};
  for (const [name, item] of Object.entries(assignments)) {
    const rawValues = item.raw.split(',').map(value => value.trim()).filter(Boolean);
    if (!rawValues.length) {
      throw cliError(`--grid ${name} requires at least one value`, 'CLI_INVALID_GRID');
    }
    grid[name] = {
      values: rawValues.map(value => valueForType(value, properties[name], name))
    };
  }
  return grid;
}

function warningSummary(warnings = []) {
  return warnings.map(warning => ({
    code: warning.code || 'UNCLASSIFIED_WARNING',
    message: warning.message || String(warning),
    ...(warning.scope ? { scope: warning.scope } : {})
  }));
}

function compactSnapshotVerification(verification) {
  const snapshot = verification?.snapshot || null;
  return {
    contract: 'TradingLabSnapshotVerification',
    version: 1,
    datasetId: verification?.datasetId || snapshot?.dataset?.id || null,
    snapshot: snapshot ? {
      id: snapshot.id,
      hash: snapshot.hash,
      symbol: snapshot.symbol,
      timeframe: snapshot.timeframe,
      firstTimestamp: snapshot.firstTimestamp,
      lastTimestamp: snapshot.lastTimestamp,
      barCount: snapshot.barCount,
      sources: snapshot.sources,
      dataset: snapshot.dataset ? {
        id: snapshot.dataset.id,
        providerId: snapshot.dataset.providerId,
        providerKind: snapshot.dataset.providerKind,
        adjustmentStatus: snapshot.dataset.adjustmentStatus
      } : null,
      qualityStatus: snapshot.qualityReport?.status || null
    } : null,
    currentRevisionId: verification?.currentRevisionId || null,
    comparedWithSameRevision: verification?.comparedWithSameRevision ?? null,
    matches: verification?.matches ?? null,
    storedBarCount: verification?.storedBarCount ?? snapshot?.barCount ?? null,
    currentBarCount: verification?.currentBarCount ?? null,
    currentHash: verification?.currentHash || null,
    counts: verification?.counts || null,
    differences: {
      changed: (verification?.changed || []).slice(0, 20),
      added: (verification?.added || []).slice(0, 20),
      missing: (verification?.missing || []).slice(0, 20),
      truncated: ['changed', 'added', 'missing'].some(
        name => (verification?.[name] || []).length > 20
      )
    }
  };
}

function benchmarkConclusion(metrics) {
  if (!metrics || !Number.isFinite(metrics.excessReturn)) {
    return {
      verdict: 'unavailable',
      statement: 'A benchmark comparison is unavailable for this result.'
    };
  }
  const points = Math.abs(metrics.excessReturn * 100);
  if (metrics.excessReturn > 0) {
    return {
      verdict: 'outperformed',
      statement: `Outperformed buy-and-hold by ${points.toFixed(2)} percentage points.`
    };
  }
  if (metrics.excessReturn < 0) {
    return {
      verdict: 'underperformed',
      statement: `Underperformed buy-and-hold by ${points.toFixed(2)} percentage points.`
    };
  }
  return {
    verdict: 'matched',
    statement: 'Matched buy-and-hold return.'
  };
}

function runIdentity(run) {
  const providerKind = run.report?.marketData?.dataset?.providerKind
    || run.report?.marketData?.dataset?.provider?.kind
    || null;
  return {
    runId: run.id,
    strategy: {
      id: run.strategy?.id || null,
      version: run.strategy?.version ?? null,
      hash: run.strategy?.contentHash || null,
      astHash: run.strategy?.astHash || null
    },
    dataset: {
      id: run.data?.datasetId || run.report?.marketData?.dataset?.id || null,
      revisionId: null,
      snapshotId: run.data?.snapshot?.id || run.report?.marketData?.snapshotId || null,
      snapshotHash: run.data?.snapshot?.hash || run.report?.marketData?.hash || null,
      symbol: run.symbol || run.report?.marketData?.symbol || null,
      timeframe: run.timeframe || run.report?.marketData?.timeframe || null,
      dateRange: run.dateRange || (
        run.report?.marketData ? {
          start: run.report.marketData.firstTimestamp,
          end: run.report.marketData.lastTimestamp
        } : null
      ),
      adjustmentStatus: run.report?.marketData?.dataset?.adjustmentStatus || null,
      provenance: sourceClassification(
        providerKind,
        run.data?.provenance?.sources || run.report?.marketData?.sources || []
      )
    },
    parameters: run.strategy?.parameters || {},
    startingCash: run.startingCash ?? run.report?.startingCash ?? null,
    executionSettings: run.executionSettings || run.report?.executionSettings || null,
    engine: run.engine || run.report?.engine || null
  };
}

function compactRun(run) {
  const identity = runIdentity(run);
  const metrics = run.metrics || run.report?.metrics || null;
  const warnings = run.report?.warnings || [];
  const route = appHash('runs', run.id, {
    strategyId: identity.strategy.id,
    strategyVersion: identity.strategy.version,
    datasetId: identity.dataset.id,
    snapshotId: identity.dataset.snapshotId,
    fromRun: run.id
  });
  return {
    contract: 'TradingLabBacktestSummary',
    version: 1,
    id: run.id,
    state: run.state,
    identity,
    conclusion: benchmarkConclusion(metrics),
    metrics: metrics ? {
      totalReturn: metrics.totalReturn,
      buyAndHoldReturn: metrics.buyAndHoldReturn,
      excessReturn: metrics.excessReturn,
      maximumDrawdown: metrics.maximumDrawdown,
      sharpeRatio: metrics.sharpeRatio,
      endingEquity: metrics.endingEquity,
      completedRoundTrips: metrics.completedRoundTrips,
      fillCount: metrics.fillCount
    } : null,
    warnings: warningSummary(warnings),
    failure: run.failure || null,
    caution: 'Historical backtest evidence is not a prediction or investment recommendation.',
    appHash: route
  };
}

function runEvidence(run) {
  if (!run || typeof run !== 'object') return run;
  const {
    report: omittedReport,
    sourceSnapshot: omittedSource,
    ...evidence
  } = run;
  return evidence;
}

function providerId(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'tiingo') return 'tiingo-eod';
  if (normalized === 'csv') return 'csv-import';
  if (normalized === 'demo' || normalized === 'synthetic') return 'deterministic-demo';
  return value;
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
  if (values.mode) input.cacheMode = values.mode;
  if (values['tail-sessions'] != null) input.tailSessions = values['tail-sessions'];
  if (values['csv-file']) {
    try {
      input.csvText = fs.readFileSync(path.resolve(values['csv-file']), 'utf8');
    } catch (error) {
      throw cliError(`Could not read --csv-file: ${error.message}`, 'CLI_FILE_READ_FAILED');
    }
  }
  if (values['provenance-manifest']) {
    input.provenanceManifest = readJsonObject(values['provenance-manifest'], '--provenance-manifest');
  }
  return input;
}

function requireConditionalNetwork(values, reason) {
  if (values['allow-network'] !== true || values.yes !== true) {
    throw cliError(
      `${reason} may contact an external provider; rerun with --allow-network and --yes`,
      'CLI_NETWORK_OPT_IN_REQUIRED',
      { requiredFlags: ['--allow-network', '--yes'] }
    );
  }
}

async function executeDataset(action, values, services) {
  const { datasets, backtests, tiingo } = services;
  if (action === 'capabilities') {
    return { data: { capabilities: datasets.capabilities() }, appHash: appHash('datasets') };
  }
  if (action === 'resolve') {
    const selection = resolveDatasetSelection(values, { datasets, backtests });
    return {
      data: { resolution: selection.identity, dataset: datasetCandidate(selection.dataset) },
      appHash: selection.appHash
    };
  }
  if (action === 'preview' || action === 'ingest') {
    const selectedProvider = providerId(values.provider);
    if (selectedProvider === 'tiingo-eod') {
      requireConditionalNetwork(values, `dataset ${action} with provider ${selectedProvider}`);
    }
    const preview = await datasets.previewDataset(selectedProvider, providerInput(values));
    if (action === 'preview') {
      return {
        data: { preview },
        desiredExitCode: preview.canPersist ? 0 : 2,
        appHash: appHash('datasets')
      };
    }
    if (!preview.canPersist) {
      return {
        data: { preview, dataset: null },
        desiredExitCode: 2,
        appHash: appHash('datasets')
      };
    }
    const dataset = datasets.persistPreview(preview.id, { name: values.name || null });
    return {
      data: {
        preview,
        dataset,
        resolution: resolvedDataset(dataset).identity
      },
      appHash: appHash('datasets', dataset.id)
    };
  }
  if (action === 'import') {
    const dataset = datasets.persistPreview(values['preview-id'], { name: values.name || null });
    return {
      data: { dataset, resolution: resolvedDataset(dataset).identity },
      appHash: appHash('datasets', dataset.id)
    };
  }
  if (action === 'list') {
    const source = values['source-kind'];
    const list = datasets.listDatasets({
      limit: values.limit,
      providerKind: values['provider-kind'] || null,
      symbol: values.symbol || null,
      timeframe: values.timeframe || null
    }).filter(item => sourceFilterMatches(item, source))
      .filter(item => values.ready == null || readyDataset(item) === values.ready);
    return {
      data: { datasets: list.map(datasetCandidate) },
      appHash: appHash('datasets')
    };
  }
  if (action === 'status' || action === 'details') {
    const dataset = datasets.getDataset(values['dataset-id'], {
      includeRevisions: action === 'details' || values.revisions === true
    });
    return { data: { dataset }, appHash: appHash('datasets', dataset.id) };
  }
  if (action === 'quality') {
    return {
      data: {
        quality: datasets.getQualityReport(values['dataset-id'], {
          revisionId: values['revision-id'] || null
        })
      },
      appHash: appHash('datasets', values['dataset-id'])
    };
  }
  if (action === 'snapshots') {
    return {
      data: { snapshots: datasets.listSnapshots(values['dataset-id']) },
      appHash: appHash('datasets', values['dataset-id'])
    };
  }
  if (action === 'snapshot-create') {
    const data = datasets.createSnapshot(values['dataset-id']);
    return { data, appHash: appHash('datasets', values['dataset-id']) };
  }
  if (action === 'snapshot-verify') {
    const verification = datasets.verifySnapshot(
      values['dataset-id'],
      values['snapshot-id'] || null
    );
    return {
      data: {
        verification: compactSnapshotVerification(verification)
      },
      desiredExitCode: verification.matches ? 0 : 2,
      appHash: appHash('datasets', values['dataset-id'])
    };
  }
  if (action === 'refresh-preview') {
    const dataset = datasets.getDataset(values['dataset-id']);
    if (dataset.provider?.id === 'tiingo-eod') {
      requireConditionalNetwork(values, `refreshing Tiingo dataset ${dataset.id}`);
    }
    const data = await datasets.previewRefresh(dataset.id, providerInput(values));
    return {
      data,
      desiredExitCode: data.preview?.canPersist ? 0 : 2,
      appHash: appHash('datasets', dataset.id)
    };
  }
  if (action === 'refresh') {
    const dataset = datasets.refreshDataset(
      values['dataset-id'],
      values['preview-id'],
      { name: values.name || null }
    );
    return {
      data: { dataset, resolution: resolvedDataset(dataset).identity },
      appHash: appHash('datasets', dataset.id)
    };
  }
  if (action === 'tiingo-cache-status') {
    return { data: { status: tiingo.cacheStatus() }, appHash: appHash('datasets') };
  }
  if (action === 'tiingo-budget-status') {
    return { data: { budget: tiingo.budgetStatus() }, appHash: appHash('datasets') };
  }
  if (action === 'tiingo-cache-list') {
    const status = tiingo.cacheStatus();
    return {
      data: {
        symbols: status.cachedSymbols,
        lastCompletedSession: status.lastCompletedSession
      },
      appHash: appHash('datasets')
    };
  }
  if (action === 'tiingo-estimate') {
    return {
      data: { estimate: tiingo.estimate(providerInput(values)) },
      appHash: appHash('datasets')
    };
  }
  if (['tiingo-ingest', 'tiingo-cache-only', 'tiingo-refresh-tail', 'tiingo-force-revalidate'].includes(action)) {
    const mode = {
      'tiingo-ingest': 'cache-first',
      'tiingo-cache-only': 'cache-only',
      'tiingo-refresh-tail': 'refresh-tail',
      'tiingo-force-revalidate': 'force-revalidate'
    }[action];
    const input = { ...providerInput(values), cacheMode: mode };
    const data = {
      estimate: tiingo.estimate(input),
      ...(await datasets.syncTiingoDataset({ ...input, name: values.name || null }))
    };
    return {
      data: {
        ...data,
        ...(data.dataset ? { resolution: resolvedDataset(data.dataset).identity } : {})
      },
      desiredExitCode: data.dataset ? 0 : 2,
      appHash: appHash('datasets', data.dataset?.id || null)
    };
  }
  if (action === 'tiingo-cache-verify') {
    const data = { cache: tiingo.verifyCache(values.symbol || null) };
    if (values['dataset-id']) {
      data.snapshot = datasets.verifySnapshot(
        values['dataset-id'],
        values['snapshot-id'] || null
      );
    }
    return {
      data,
      desiredExitCode: data.cache.valid !== false && data.snapshot?.matches !== false ? 0 : 2,
      appHash: appHash('datasets', values['dataset-id'] || null)
    };
  }
  if (action === 'tiingo-report') {
    return {
      data: { report: tiingo.acquisitionReport({ limit: values.limit }) },
      appHash: appHash('datasets')
    };
  }
  throw cliError(`Unsupported dataset action ${action}`, 'CLI_UNKNOWN_ACTION');
}

function backtestInput(values, strategySelection, datasetSelection) {
  return {
    strategyId: strategySelection.strategy.id,
    strategyVersion: strategySelection.strategy.version,
    marketDataSnapshotId: datasetSelection.identity.snapshotId,
    startingCash: values['starting-cash'],
    parameters: parametersFrom(values, strategySelection.strategy),
    ...(values.symbol ? { symbol: values.symbol } : {}),
    ...(values.timeframe ? { timeframe: values.timeframe } : {}),
    ...(values.from ? { startDate: values.from } : {}),
    ...(values.to ? { endDate: values.to } : {})
  };
}

function filteredRuns(values, backtests) {
  const limit = Math.min(100, Math.max(1, Number(values.limit) || 20));
  return backtests.listRuns(100).filter(run => {
    if (values.state && run.state !== values.state) return false;
    if (values.strategy && run.strategy?.id !== values.strategy) return false;
    if (values.symbol && String(run.symbol).toUpperCase() !== String(values.symbol).toUpperCase()) return false;
    if (values['dataset-id'] && run.data?.datasetId !== values['dataset-id']) return false;
    return true;
  }).slice(0, limit);
}

async function executeBacktest(action, values, services) {
  const { backtests, datasets } = services;
  if (action === 'run') {
    const strategy = resolveStrategySelection(values, backtests);
    const dataset = resolveDatasetSelection(values, { datasets, backtests });
    const run = backtests.runSavedStrategy(backtestInput(values, strategy, dataset));
    const summary = compactRun(run);
    return {
      data: {
        run: summary,
        resolved: {
          strategy: strategy.identity,
          dataset: dataset.identity,
          parameters: run.strategy?.parameters || {}
        }
      },
      desiredExitCode: run.state === 'completed' ? 0 : 2,
      appHash: summary.appHash
    };
  }
  if (action === 'list') {
    const runs = filteredRuns(values, backtests)
      .map(run => backtests.getRun(run.id))
      .map(compactRun);
    return { data: { runs }, appHash: appHash('runs') };
  }
  if (action === 'show') {
    const run = backtests.getRun(values['run-id']);
    const summary = compactRun(run);
    return {
      data: { summary, evidence: runEvidence(run) },
      appHash: summary.appHash
    };
  }
  if (action === 'report') {
    const run = backtests.getRun(values['run-id']);
    if (!run.report) {
      throw cliError(
        `A report is unavailable while run state is ${run.state}`,
        'BACKTEST_REPORT_NOT_READY',
        { runId: run.id, state: run.state },
        2
      );
    }
    const summary = compactRun(run);
    return {
      data: { summary, report: run.report },
      markdown: run.report.markdown,
      appHash: summary.appHash
    };
  }
  if (action === 'compare') {
    const ids = values['run-id'] || [];
    if (ids.length < 2 || ids.length > 10) {
      throw cliError(
        'Backtest comparison requires 2-10 --run-id values',
        'INVALID_BACKTEST_COMPARISON'
      );
    }
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) {
        throw cliError(`Run ${id} was provided more than once`, 'CLI_DUPLICATE_RUN_ID');
      }
      seen.add(id);
    }
    const runs = ids.map(id => backtests.getRun(id));
    const noncompleted = runs.filter(run => run.state !== 'completed');
    if (noncompleted.length) {
      throw cliError(
        'Every compared backtest must be completed',
        'BACKTEST_COMPARISON_NOT_READY',
        { runs: noncompleted.map(run => ({ id: run.id, state: run.state })) },
        2
      );
    }
    const summaries = runs.map(compactRun);
    const baseline = summaries[0];
    return {
      data: {
        contract: 'TradingLabBacktestComparison',
        version: 1,
        baselineRunId: baseline.id,
        runs: summaries.map(item => ({
          ...item,
          differencesFromBaseline: item.metrics && baseline.metrics ? {
            totalReturn: item.metrics.totalReturn - baseline.metrics.totalReturn,
            buyAndHoldReturn: item.metrics.buyAndHoldReturn - baseline.metrics.buyAndHoldReturn,
            excessReturn: item.metrics.excessReturn - baseline.metrics.excessReturn,
            maximumDrawdown: item.metrics.maximumDrawdown - baseline.metrics.maximumDrawdown,
            sharpeRatio: item.metrics.sharpeRatio == null || baseline.metrics.sharpeRatio == null
              ? null
              : item.metrics.sharpeRatio - baseline.metrics.sharpeRatio
          } : null
        })),
        caution: 'Comparison ranks historical outcomes only and is not an investment recommendation.'
      },
      appHash: appHash('runs', baseline.id)
    };
  }
  if (action === 'reproduce') {
    const original = backtests.getRun(values['run-id']);
    const run = backtests.reproduceRun(values['run-id']);
    const summary = compactRun(run);
    const verification = run.state === 'completed' ? {
      exactMetricsMatch: isDeepStrictEqual(run.metrics, original.metrics),
      strategyHashMatch: run.strategy?.contentHash === original.strategy?.contentHash,
      strategyAstHashMatch: run.strategy?.astHash === original.strategy?.astHash,
      snapshotHashMatch: run.data?.snapshot?.hash === original.data?.snapshot?.hash,
      parametersMatch: isDeepStrictEqual(
        run.strategy?.parameters || {},
        original.strategy?.parameters || {}
      )
    } : null;
    const exactMatch = verification
      ? Object.values(verification).every(Boolean)
      : false;
    return {
      data: {
        run: summary,
        reproductionOf: values['run-id'],
        verification
      },
      desiredExitCode: run.state === 'completed' && exactMatch ? 0 : 2,
      appHash: summary.appHash
    };
  }
  throw cliError(`Unsupported backtest action ${action}`, 'CLI_UNKNOWN_ACTION');
}

async function executeStrategy(action, values, services) {
  const { backtests } = services;
  if (action === 'validate') {
    const validation = backtests.validateSource(sourceFrom(values));
    return {
      data: { validation },
      desiredExitCode: validation.ok ? 0 : 2,
      appHash: appHash('strategies')
    };
  }
  if (action === 'save') {
    const result = backtests.createStrategyVersion({ source: sourceFrom(values) });
    const strategy = result.strategy;
    return {
      data: {
        ...result,
        resolved: {
          strategyId: strategy.id,
          strategyVersion: strategy.version,
          strategyHash: strategy.contentHash,
          astHash: strategy.astHash
        }
      },
      appHash: appHash('strategies', null, {
        strategyId: strategy.id,
        strategyVersion: strategy.version
      })
    };
  }
  if (action === 'list') {
    return {
      data: { strategies: backtests.listStrategies() },
      appHash: appHash('strategies')
    };
  }
  if (action === 'show') {
    const selection = resolveStrategySelection(values, backtests);
    return {
      data: { strategy: selection.strategy, resolved: selection.identity },
      appHash: selection.appHash
    };
  }
  if (['run', 'report', 'reproduce'].includes(action)) {
    return executeBacktest(action, values, services);
  }
  throw cliError(`Unsupported strategy action ${action}`, 'CLI_UNKNOWN_ACTION');
}

function experimentSpecFrom(values, services) {
  if (values.spec != null && values['spec-file'] != null) {
    throw cliError('Use either --spec or --spec-file, not both', 'CLI_CONFLICTING_OPTIONS');
  }
  if (values.spec != null) {
    if (!values.spec || typeof values.spec !== 'object' || Array.isArray(values.spec)) {
      throw cliError('--spec must be a JSON object', 'CLI_INVALID_EXPERIMENT_SPEC');
    }
    return values.spec;
  }
  if (values['spec-file'] != null) {
    return readJsonObject(values['spec-file'], '--spec-file');
  }
  const strategy = resolveStrategySelection(values, services.backtests);
  const panelRequested = values.type === 'panel-walk-forward'
    || values['universe-id']
    || values['universe-snapshot-id'];
  if (panelRequested) {
    if (!services.universes) {
      throw cliError('Research universe service is unavailable', 'UNIVERSE_SERVICE_UNAVAILABLE');
    }
    const snapshot = values['universe-snapshot-id']
      ? services.universes.getSnapshot(values['universe-snapshot-id'])
      : services.universes.listSnapshots({
        definitionId: values['universe-id'],
        limit: 1
      })[0];
    if (!snapshot) {
      throw cliError(
        `Universe ${values['universe-id'] || ''} does not have a complete immutable snapshot`,
        'UNIVERSE_SNAPSHOT_REQUIRED',
        { universeId: values['universe-id'] || null },
        2
      );
    }
    if (values['universe-id'] && snapshot.definition.id !== values['universe-id']) {
      throw cliError(
        'The selected universe snapshot belongs to a different definition',
        'UNIVERSE_SNAPSHOT_MISMATCH',
        {
          requestedUniverseId: values['universe-id'],
          snapshotUniverseId: snapshot.definition.id,
          snapshotId: snapshot.id
        },
        2
      );
    }
    const hypothesis = String(values.hypothesis || '').trim();
    const decisionRule = String(values['decision-rule'] || '').trim();
    if (!hypothesis || !decisionRule) {
      throw cliError(
        'Panel experiments require --hypothesis and --decision-rule before any work is queued',
        'PANEL_RESEARCH_PROTOCOL_REQUIRED',
        { requiredOptions: ['--hypothesis', '--decision-rule'] }
      );
    }
    return {
      type: 'panel-walk-forward',
      strategyId: strategy.strategy.id,
      strategyVersion: strategy.strategy.version,
      universeSnapshotId: snapshot.id,
      hypothesis,
      decisionRule,
      ...(values['cash-proxy'] === 'BIL'
        ? { cashProxy: { mode: 'risk-context-only', symbol: 'BIL' } }
        : {}),
      startingCash: values['starting-cash'] ?? 10000,
      searchSpace: gridFrom(values, strategy.strategy),
      objective: 'excess-return',
      executionProfiles: {
        selection: values['selection-profile'] || 'baseline',
        stress: values['stress-profile'] || 'conservative'
      },
      validation: {
        mode: values['walk-mode'] || 'rolling',
        trainingBars: values['training-bars'] ?? 756,
        validationBars: values['validation-bars'] ?? 252,
        stepBars: values['step-bars'] ?? 252,
        lockedTestBars: values['locked-test-bars'] ?? 504
      }
    };
  }
  const dataset = resolveDatasetSelection(values, {
    datasets: services.datasets,
    backtests: services.backtests
  });
  const type = values.type || 'walk-forward';
  return {
    type,
    strategyId: strategy.strategy.id,
    strategyVersion: strategy.strategy.version,
    marketDataSnapshotId: dataset.identity.snapshotId,
    startingCash: values['starting-cash'] ?? 10000,
    searchSpace: gridFrom(values, strategy.strategy),
    objective: values.objective || 'total-return',
    executionProfiles: {
      selection: values['selection-profile'] || 'baseline',
      stress: values['stress-profile'] || 'conservative'
    },
    ...(type === 'walk-forward' ? {
      validation: {
        mode: values['walk-mode'] || 'rolling',
        trainingBars: values['training-bars'] ?? 126,
        validationBars: values['validation-bars'] ?? 42,
        stepBars: values['step-bars'] ?? 42,
        lockedTestBars: values['locked-test-bars'] ?? 42
      }
    } : {})
  };
}

function compactExperiment(experiment) {
  const spec = experiment.spec || null;
  const metrics = experiment.result?.outOfSample?.metrics
    || experiment.result?.selected?.metrics
    || experiment.summary?.metrics
    || null;
  const panel = experiment.result?.lockedTest?.panel
    || experiment.result?.outOfSample?.panel
    || experiment.summary?.panel
    || null;
  const isPanel = spec?.type === 'panel-walk-forward';
  return {
    contract: 'TradingLabExperimentSummary',
    version: 1,
    id: experiment.id,
    state: experiment.state,
    specId: experiment.specId,
    specHash: experiment.specHash,
    type: spec?.type || null,
    objective: spec?.objective || null,
    strategy: spec?.strategy ? {
      id: spec.strategy.id,
      version: spec.strategy.version,
      hash: spec.strategy.contentHash
    } : null,
    dataset: spec?.marketData ? {
      id: spec.marketData.dataset?.id || null,
      snapshotId: spec.marketData.snapshotId,
      snapshotHash: spec.marketData.hash,
      provenance: sourceClassification(spec.marketData.dataset?.providerKind)
    } : null,
    universe: spec?.universe ? {
      id: spec.universe.definitionId || spec.universe.id,
      name: spec.universe.label || null,
      snapshotId: spec.universe.snapshotId || null,
      snapshotHash: spec.universe.hash,
      memberCount: spec.universe.members?.length || null,
      categoryCount: spec.universe.categories?.length || null,
      provenance: sourceClassification(spec.universe.provider?.kind || 'real-provider')
    } : null,
    candidateCount: spec?.workload?.candidateCount ?? null,
    totalEvaluations: spec?.workload?.totalEvaluations ?? experiment.progress?.totalEvaluations ?? null,
    progress: experiment.progress,
    metrics,
    panel,
    conclusion: isPanel
      ? {
        verdict: panel == null || !Number.isFinite(panel.categoryBalancedMedianExcessReturn)
          ? 'unavailable'
          : panel.categoryBalancedMedianExcessReturn > 0
            ? 'positive-panel-evidence'
            : panel.categoryBalancedMedianExcessReturn < 0
              ? 'negative-panel-evidence'
              : 'matched-panel-benchmark',
        categoryBalancedMedianExcessReturn: panel?.categoryBalancedMedianExcessReturn ?? null,
        benchmarkWinShare: panel?.benchmarkWinShare ?? null,
        boundary: 'Cross-sectional medians and breadth are not a portfolio return.'
      }
      : benchmarkConclusion(metrics),
    warnings: warningSummary(experiment.result?.warnings || experiment.summary?.warnings || []),
    failure: experiment.failure || null,
    reproductionOf: experiment.reproductionOf || null,
    caution: 'Robustness tests reduce some forms of research bias but do not establish future performance.',
    appHash: appHash('experiments', experiment.id, isPanel ? {
      strategyId: spec.strategy.id,
      strategyVersion: spec.strategy.version,
      universeId: spec.universe.definitionId || spec.universe.id,
      universeSnapshotId: spec.universe.snapshotId
    } : {})
  };
}

async function executeExperiment(action, values, services) {
  const { experiments, backtests, datasets } = services;
  if (action === 'capabilities') {
    return { data: capabilityManifest(), appHash: appHash('experiments') };
  }
  if (action === 'preview') {
    const preview = experiments.previewExperiment(experimentSpecFrom(values, services));
    return {
      data: {
        preview,
        resolved: {
          strategy: preview.spec.strategy,
          ...(preview.spec.type === 'panel-walk-forward'
            ? { universe: preview.spec.universe }
            : { dataset: preview.spec.marketData }),
          parameters: preview.spec.candidates
        }
      },
      appHash: appHash('experiments')
    };
  }
  if (action === 'create' || action === 'run') {
    const created = experiments.createExperiment(experimentSpecFrom(values, services));
    const experiment = action === 'run'
      ? await experiments.waitForExperiment(created.id, { timeoutMs: values['timeout-ms'] || 120000 })
      : created;
    const summary = compactExperiment(experiment);
    return {
      data: { experiment: summary },
      desiredExitCode: action === 'run' && experiment.state !== 'completed' ? 2 : 0,
      appHash: summary.appHash
    };
  }
  if (action === 'list') {
    return {
      data: {
        experiments: experiments.listExperiments({
          limit: values.limit,
          state: values.state || null
        }).map(compactExperiment)
      },
      appHash: appHash('experiments')
    };
  }
  if (action === 'status') {
    const experiment = experiments.getExperiment(
      values['experiment-id'],
      { includeResult: false }
    );
    const summary = compactExperiment(experiment);
    return { data: { experiment: summary }, appHash: summary.appHash };
  }
  if (action === 'cancel') {
    const experiment = experiments.cancelExperiment(values['experiment-id']);
    const summary = compactExperiment(experiment);
    return {
      data: { experiment: summary },
      desiredExitCode: TERMINAL_EXPERIMENT_STATES.has(experiment.state) ? 2 : 0,
      appHash: summary.appHash
    };
  }
  if (action === 'results') {
    const experiment = experiments.getExperiment(values['experiment-id'], { includeResult: true });
    const summary = compactExperiment(experiment);
    return {
      data: { summary, experiment },
      desiredExitCode: experiment.state === 'completed' ? 0 : 2,
      appHash: summary.appHash
    };
  }
  if (action === 'evaluations') {
    const experiment = experiments.getExperiment(
      values['experiment-id'],
      { includeResult: false }
    );
    return {
      data: {
        experiment: compactExperiment(experiment),
        evaluations: experiments.listEvaluationSummaries(values['experiment-id'], {
          page: values.page,
          limit: values.limit,
          role: values.role || null,
          fold: values.fold ?? null
        })
      },
      appHash: appHash('experiments', values['experiment-id'])
    };
  }
  if (action === 'evaluation') {
    const experiment = experiments.getExperiment(
      values['experiment-id'],
      { includeResult: false }
    );
    return {
      data: {
        experiment: compactExperiment(experiment),
        evaluation: experiments.getEvaluation(
          values['experiment-id'],
          values['evaluation-id']
        )
      },
      appHash: appHash('experiments', values['experiment-id'])
    };
  }
  if (action === 'report') {
    const report = experiments.getExperimentReport(values['experiment-id']);
    const experiment = experiments.getExperiment(
      values['experiment-id'],
      { includeResult: true }
    );
    return {
      data: { summary: compactExperiment(experiment), report },
      markdown: report.markdown,
      html: report.html,
      appHash: appHash('experiments', values['experiment-id'])
    };
  }
  if (action === 'compare') {
    return {
      data: {
        comparison: experiments.compareExperiments(values['experiment-id'])
      },
      appHash: appHash('experiments', values['experiment-id'][0])
    };
  }
  if (action === 'snapshot-verify') {
    const dataset = datasets.datasetForSnapshot(values['snapshot-id']);
    const rawVerification = dataset
      ? datasets.verifySnapshot(dataset.id, values['snapshot-id'])
      : backtests.verifyMarketDataSnapshot(values['snapshot-id']);
    return {
      data: {
        verification: compactSnapshotVerification(rawVerification),
        ...(dataset ? {
          resolution: resolvedDataset(
            datasets.getDataset(dataset.id),
            backtests.getMarketDataSnapshot(values['snapshot-id'])
          ).identity
        } : {})
      },
      desiredExitCode: rawVerification.matches ? 0 : 2,
      appHash: appHash('datasets', dataset?.id || null)
    };
  }
  if (action === 'reproduce') {
    const created = experiments.reproduceExperiment(values['experiment-id']);
    const experiment = values.wait
      ? await experiments.waitForExperiment(created.id, { timeoutMs: values['timeout-ms'] })
      : created;
    const summary = compactExperiment(experiment);
    return {
      data: { experiment: summary, reproductionOf: values['experiment-id'] },
      desiredExitCode: values.wait && experiment.state !== 'completed' ? 2 : 0,
      appHash: summary.appHash
    };
  }
  if (action === 'evaluation-reproduce') {
    const run = experiments.reproduceEvaluation(
      values['experiment-id'],
      values['evaluation-id']
    );
    const summary = compactRun(run);
    return {
      data: { run: summary },
      desiredExitCode: run.state === 'completed' ? 0 : 2,
      appHash: summary.appHash
    };
  }
  throw cliError(`Unsupported experiment action ${action}`, 'CLI_UNKNOWN_ACTION');
}

module.exports = {
  appHash,
  benchmarkConclusion,
  cliError,
  compactExperiment,
  compactRun,
  compactSnapshotVerification,
  executeBacktest,
  executeDataset,
  executeExperiment,
  executeStrategy,
  experimentSpecFrom,
  gridFrom,
  parametersFrom,
  resolveDatasetSelection,
  resolveStrategySelection,
  runEvidence,
  sourceClassification
};
