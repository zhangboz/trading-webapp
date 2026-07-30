'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const packageMetadata = require('../package.json');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DATABASE = path.join(ROOT, 'data', 'trading.db');
const ENV_PATH = path.join(ROOT, '.env');

function selectedDatabase(values = {}, environment = process.env) {
  return path.resolve(values.db || environment.TRADING_DB_PATH || DEFAULT_DATABASE);
}

function environmentFileValues(filePath = ENV_PATH) {
  const configured = new Map();
  if (!fs.existsSync(filePath)) return configured;
  const text = fs.readFileSync(filePath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let raw = match[2].replace(/\s+#.*$/, '').trim();
    if ((raw.startsWith('"') && raw.endsWith('"'))
      || (raw.startsWith("'") && raw.endsWith("'"))) {
      raw = raw.slice(1, -1);
    }
    configured.set(match[1], raw);
  }
  return configured;
}

function configuredEnvironmentKeys(filePath = ENV_PATH) {
  return new Set(
    [...environmentFileValues(filePath)]
      .filter(([, value]) => String(value).trim())
      .map(([name]) => name)
  );
}

function configuredValue(name, fileValues, environment) {
  if (Object.hasOwn(environment, name)) return String(environment[name] || '').trim();
  return String(fileValues.get(name) || '').trim();
}

function configuredFlag(name, fileValues, environment) {
  return Boolean(configuredValue(name, fileValues, environment));
}

function dependencyStatus() {
  const dependencies = [
    ['express', __dirname],
    ['better-sqlite3', __dirname],
    ['vite', path.join(ROOT, 'client')]
  ];
  return dependencies.map(([name, lookup]) => {
    try {
      require.resolve(name, { paths: [lookup] });
      return { name, ready: true };
    } catch {
      return { name, ready: false };
    }
  });
}

function healthProbe({ host = '127.0.0.1', port = 3002, timeoutMs = 500 } = {}) {
  return new Promise(resolve => {
    const request = http.get({
      host,
      port,
      path: '/api/health',
      timeout: timeoutMs
    }, response => {
      response.resume();
      resolve({ reachable: response.statusCode === 200, statusCode: response.statusCode });
    });
    request.on('timeout', () => {
      request.destroy();
      resolve({ reachable: false, statusCode: null });
    });
    request.on('error', () => resolve({ reachable: false, statusCode: null }));
  });
}

function configuredServerPort({
  environment = process.env,
  envPath = ENV_PATH
} = {}) {
  const envValues = environmentFileValues(envPath);
  const configuredPort = Number(configuredValue('PORT', envValues, environment));
  return Number.isInteger(configuredPort) && configuredPort > 0
    ? configuredPort
    : 3002;
}

async function localServerStatus(options = {}) {
  const port = configuredServerPort(options);
  const status = await healthProbe({
    port,
    timeoutMs: options.timeoutMs
  });
  return { ...status, host: '127.0.0.1', port };
}

async function doctorReport(values = {}, { environment = process.env, envPath = ENV_PATH } = {}) {
  const databasePath = selectedDatabase(values, environment);
  const dependencies = dependencyStatus();
  const envValues = environmentFileValues(envPath);
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const server = await localServerStatus({
    environment,
    envPath
  });
  return {
    contract: 'TradingLabDoctor',
    version: 1,
    sideEffectFree: true,
    runtime: {
      node: process.versions.node,
      requiredNode: packageMetadata.engines?.node || '>=22',
      supported: nodeMajor >= 22,
      platform: process.platform,
      architecture: process.arch
    },
    dependencies,
    database: {
      path: databasePath,
      exists: fs.existsSync(databasePath),
      sharedAppDatabase: databasePath === path.resolve(DEFAULT_DATABASE),
      ...(fs.existsSync(databasePath) ? { bytes: fs.statSync(databasePath).size } : {})
    },
    environment: {
      fileExists: fs.existsSync(envPath),
      tiingoConfigured: configuredFlag('TIINGO_API_KEY', envValues, environment),
      finnhubConfigured: configuredFlag('FINNHUB_API_KEY', envValues, environment),
      adminTokenConfigured: configuredFlag('ADMIN_TOKEN', envValues, environment),
      tiingoSchedulerEnabled: configuredValue(
        'TIINGO_SCHEDULER_ENABLED',
        envValues,
        environment
      ).toLowerCase() === 'true'
    },
    server: {
      ...server,
      sharedDatabaseWriter: server.reachable ? 'wal-shared' : 'available-for-cli',
      sharedCliMutationReady: true
    },
    ready: nodeMajor >= 22 && dependencies.every(item => item.ready)
  };
}

function smokeFailure(message, details = null) {
  const error = new Error(message);
  error.apiCode = 'AGENT_SMOKE_FAILED';
  error.details = details;
  return error;
}

async function smokeReport({ timeoutMs = 120000 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-lab-agent-smoke-'));
  const databasePath = path.join(directory, 'smoke.db');
  const previous = {
    TRADING_DB_PATH: process.env.TRADING_DB_PATH,
    TIINGO_API_KEY: process.env.TIINGO_API_KEY,
    FINNHUB_API_KEY: process.env.FINNHUB_API_KEY,
    ADMIN_TOKEN: process.env.ADMIN_TOKEN,
    TIINGO_SCHEDULER_ENABLED: process.env.TIINGO_SCHEDULER_ENABLED
  };
  process.env.TRADING_DB_PATH = databasePath;
  process.env.TIINGO_API_KEY = '';
  process.env.FINNHUB_API_KEY = '';
  process.env.ADMIN_TOKEN = '';
  process.env.TIINGO_SCHEDULER_ENABLED = 'false';

  let serverModule;
  const startedAt = Date.now();
  try {
    // This module is intentionally loaded only after the isolated environment
    // is fixed, so dotenv cannot redirect the smoke run to shared state.
    serverModule = require('./index');
    await serverModule.initDB({
      silent: true,
      tiingoApiKey: () => undefined,
      tiingoFetchImpl: async () => {
        throw smokeFailure('The isolated smoke workflow attempted network access');
      }
    });
    const backtests = serverModule.getBacktestService();
    const datasets = serverModule.getMarketDatasetService();
    const strategies = backtests.listStrategies();
    const selectedStrategy = strategies.find(item => item.id === 'sma-crossover');
    if (!selectedStrategy) throw smokeFailure('Seeded SMA strategy was not available');
    const source = backtests.getStrategyVersion(selectedStrategy.id, selectedStrategy.latestVersion);
    const validation = backtests.validateSource(source.source);
    if (!validation.ok) throw smokeFailure('Seeded SMA strategy did not validate', validation.diagnostics);
    const dataset = datasets.listDatasets({ providerKind: 'demo', symbol: 'AAPL', timeframe: '1d' })
      .find(item => item.currentSnapshot?.id);
    if (!dataset) throw smokeFailure('Seeded demo dataset did not have a current snapshot');
    const run = backtests.runSavedStrategy({
      strategyId: selectedStrategy.id,
      strategyVersion: selectedStrategy.latestVersion,
      marketDataSnapshotId: dataset.currentSnapshot.id,
      startingCash: 10000,
      parameters: { fastPeriod: 10, slowPeriod: 30 }
    });
    if (run.state !== 'completed' || !run.report) throw smokeFailure('Smoke backtest did not complete', run.failure);
    const verification = datasets.verifySnapshot(dataset.id, dataset.currentSnapshot.id);
    if (!verification.matches) throw smokeFailure('Smoke snapshot verification failed', verification);
    const reproduced = backtests.reproduceRun(run.id);
    if (reproduced.state !== 'completed') throw smokeFailure('Smoke reproduction did not complete', reproduced.failure);
    if (!isDeepStrictEqual(reproduced.metrics, run.metrics)) {
      throw smokeFailure('Smoke reproduction metrics did not match');
    }
    if (reproduced.strategy.contentHash !== run.strategy.contentHash
      || reproduced.data.snapshot.hash !== run.data.snapshot.hash) {
      throw smokeFailure('Smoke reproduction identity did not match');
    }
    if (Date.now() - startedAt > Number(timeoutMs)) {
      throw smokeFailure(`Smoke workflow exceeded ${timeoutMs} ms`);
    }
    return {
      contract: 'TradingLabSmokeReport',
      version: 1,
      passed: true,
      isolatedDatabase: true,
      networkCalls: 0,
      strategy: {
        id: run.strategy.id,
        version: run.strategy.version,
        contentHash: run.strategy.contentHash
      },
      dataset: {
        id: dataset.id,
        sourceKind: dataset.provider.kind,
        snapshotId: run.data.snapshot.id,
        snapshotHash: run.data.snapshot.hash
      },
      run: {
        id: run.id,
        state: run.state,
        metrics: run.metrics
      },
      reproduction: {
        id: reproduced.id,
        state: reproduced.state,
        exactMetricsMatch: true
      },
      durationMs: Date.now() - startedAt
    };
  } finally {
    try {
      await serverModule?.closeDatabase();
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

module.exports = {
  DEFAULT_DATABASE,
  configuredEnvironmentKeys,
  configuredServerPort,
  environmentFileValues,
  doctorReport,
  healthProbe,
  localServerStatus,
  selectedDatabase,
  smokeReport
};
