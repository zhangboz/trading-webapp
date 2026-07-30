'use strict';

const path = require('node:path');
const packageMetadata = require('../package.json');
const {
  CliUsageError,
  assertSafety,
  errorEnvelope,
  helpDocument,
  helpText,
  manifest,
  parseInvocation,
  successEnvelope
} = require('./labCliCore');
const {
  DEFAULT_DATABASE,
  doctorReport,
  localServerStatus,
  selectedDatabase,
  smokeReport
} = require('./labCliSystem');
const { executePortfolioAction } = require('./labCliPortfolio');
const { executeUniverse } = require('./labCliUniverse');
const {
  executeBacktest,
  executeDataset,
  executeExperiment,
  executeStrategy
} = require('./labCliResearch');

function commandName(definition) {
  return definition.resource === 'root'
    ? definition.action
    : `${definition.resource}.${definition.action}`;
}

function effectsFor(
  definition,
  values,
  databasePath = null,
  { opened = databasePath != null } = {}
) {
  const usesDatabase = databasePath != null;
  const temporarySmoke = definition.resource === 'root' && definition.action === 'smoke';
  return {
    persistentMutation: definition.effects.persistentMutation,
    database: {
      opened: temporarySmoke ? true : opened,
      readOnly: usesDatabase ? !definition.effects.persistentMutation : null,
      path: databasePath,
      sharedAppDatabase: usesDatabase
        ? path.resolve(databasePath) === path.resolve(DEFAULT_DATABASE)
        : null,
      ...(temporarySmoke ? {
        temporary: true,
        cleanedUp: true
      } : {}),
      ...(usesDatabase && definition.effects.persistentMutation ? {
        visibleAfterServerStart: true
      } : {})
    },
    network: {
      capability: definition.effects.networkAccess,
      allowed: values['allow-network'] === true
    }
  };
}

function definitionUsesDatabase(definition) {
  return (definition.resource !== 'root' || definition.action === 'bootstrap')
    && !(definition.resource === 'portfolio' && definition.action === 'example');
}

async function assertSharedMutationAvailable(
  definition,
  databasePath,
  { serverStatus = localServerStatus } = {}
) {
  // Native SQLite runs the app and CLI in WAL mode with short IMMEDIATE
  // transactions. The server no longer owns an exported in-memory copy, so a
  // confirmed CLI mutation can safely share the database with the local UI.
  void definition;
  void databasePath;
  void serverStatus;
}

function primitive(value) {
  if (value == null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function rowsForTable(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [{ value: data }];
  const entries = Object.entries(data);
  const array = entries.find(([, value]) => Array.isArray(value));
  if (array) return array[1];
  return [data];
}

function tableRow(row) {
  if (row?.contract === 'TradingLabBacktestSummary') {
    return {
      run: row.id,
      state: row.state,
      strategy: row.identity?.strategy?.id,
      version: row.identity?.strategy?.version,
      symbol: row.identity?.dataset?.symbol,
      source: row.identity?.dataset?.provenance?.category,
      return: row.metrics?.totalReturn,
      benchmark: row.metrics?.buyAndHoldReturn,
      excess: row.metrics?.excessReturn,
      drawdown: row.metrics?.maximumDrawdown,
      sharpe: row.metrics?.sharpeRatio,
      warnings: row.warnings?.map(item => item.code).join(', '),
      route: row.appHash
    };
  }
  if (row?.contract === 'TradingLabExperimentSummary') {
    return {
      experiment: row.id,
      state: row.state,
      type: row.type,
      strategy: row.strategy?.id,
      universe: row.universe?.id,
      candidates: row.candidateCount,
      evaluations: row.totalEvaluations,
      return: row.metrics?.totalReturn,
      excess: row.metrics?.excessReturn,
      panelExcess: row.panel?.categoryBalancedMedianExcessReturn,
      breadth: row.panel?.benchmarkWinShare,
      drawdown: row.metrics?.maximumDrawdown,
      sharpe: row.metrics?.sharpeRatio,
      warnings: row.warnings?.map(item => item.code).join(', '),
      route: row.appHash
    };
  }
  if (row?.contract === 'TradingLabPortfolioBacktestSummary') {
    return {
      run: row.id,
      state: row.state,
      strategy: row.strategy?.type,
      universe: row.datasets?.map(item => item.symbol).join(', '),
      source: [...new Set(row.datasets?.map(item => item.provenance?.category))].join(', '),
      return: row.metrics?.totalReturn,
      benchmark: row.metrics?.buyAndHoldReturn,
      excess: row.metrics?.excessReturn,
      drawdown: row.metrics?.maximumDrawdown,
      sharpe: row.metrics?.sharpeRatio,
      warnings: row.warnings?.map(item => item.code).join(', '),
      route: row.appHash
    };
  }
  if (row?.datasetId && row?.snapshotId && row?.provenance) {
    return {
      dataset: row.datasetId,
      name: row.name,
      state: row.state,
      symbol: row.symbol,
      timeframe: row.timeframe,
      source: row.provenance.category,
      snapshot: row.snapshotId,
      route: row.appHash
    };
  }
  return row;
}

function renderTable(data) {
  const rows = rowsForTable(data);
  if (!rows.length) return '(no rows)';
  const objects = rows.map(tableRow).map(row => (
    row && typeof row === 'object' && !Array.isArray(row) ? row : { value: row }
  ));
  const columns = [...new Set(objects.flatMap(row => Object.keys(row)))];
  const widths = new Map(columns.map(column => [
    column,
    Math.min(60, Math.max(
      column.length,
      ...objects.map(row => primitive(row[column]).length)
    ))
  ]));
  const line = (left, middle, right, fill) => (
    left + columns.map(column => fill.repeat(widths.get(column) + 2)).join(middle) + right
  );
  const cell = (value, column) => {
    const width = widths.get(column);
    const text = primitive(value);
    const clipped = text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
    return ` ${clipped.padEnd(width)} `;
  };
  return [
    line('+', '+', '+', '-'),
    `|${columns.map(column => cell(column, column)).join('|')}|`,
    line('+', '+', '+', '='),
    ...objects.map(row => `|${columns.map(column => cell(row[column], column)).join('|')}|`),
    line('+', '+', '+', '-')
  ].join('\n');
}

function renderOutput(envelope, values, result = {}) {
  const format = values.format || 'json';
  if (format === 'json') {
    return JSON.stringify(envelope, null, values.pretty ? 2 : 0);
  }
  if (format === 'markdown') {
    if (result.markdown) return result.markdown;
    return `\`\`\`json\n${JSON.stringify(envelope.data, null, 2)}\n\`\`\``;
  }
  if (format === 'html') {
    if (result.html) return result.html;
    return `<pre>${JSON.stringify(envelope.data, null, 2)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')}</pre>`;
  }
  if (format === 'text') {
    if (result.text) return result.text;
    return JSON.stringify(envelope.data, null, 2);
  }
  return renderTable(envelope.data);
}

function rootResult(definition, values) {
  if (definition.action === 'help') {
    const document = helpDocument(values.resource || null, values.action || null);
    return {
      data: document,
      text: helpText(document)
    };
  }
  if (definition.action === 'manifest') return { data: manifest() };
  if (definition.action === 'version') {
    return {
      data: {
        contract: 'TradingLabCliVersion',
        version: 1,
        package: packageMetadata.name,
        packageVersion: packageMetadata.version,
        node: process.versions.node
      },
      text: `${packageMetadata.name} ${packageMetadata.version}`
    };
  }
  return null;
}

async function executeWithDatabase(definition, values, loadServer = () => require('./index')) {
  const databasePath = selectedDatabase(values);
  const previousDatabasePath = process.env.TRADING_DB_PATH;
  process.env.TRADING_DB_PATH = databasePath;
  let server;
  try {
    server = loadServer();
    const needsExperimentWorker = definition.resource === 'experiment'
      && (
        definition.action === 'run'
        || (definition.action === 'reproduce' && values.wait === true)
      );
    await server.initDB({
      silent: true,
      readOnly: !definition.effects.persistentMutation,
      backgroundWork: needsExperimentWorker
    });
    if (values['catalog-db']) {
      if (typeof server.attachMarketDataCatalog !== 'function') {
        throw new CliUsageError(
          'This Trading Lab runtime does not support --catalog-db',
          'CLI_CATALOG_DATABASE_UNAVAILABLE'
        );
      }
      server.attachMarketDataCatalog(values['catalog-db']);
    }
    const services = {
      backtests: server.getBacktestService(),
      datasets: server.getMarketDatasetService(),
      experiments: server.getExperimentService(),
      portfolioBacktestService: server.getPortfolioBacktestService(),
      tiingo: server.getTiingoCacheService(),
      universes: server.getResearchUniverseService()
    };
    if (definition.resource === 'root' && definition.action === 'bootstrap') {
      const strategies = services.backtests.listStrategies();
      const datasets = services.datasets.listDatasets({ limit: 200 });
      return {
        result: {
          data: {
            contract: 'TradingLabBootstrapResult',
            version: 1,
            initialized: true,
            strategyCount: strategies.length,
            datasetCount: datasets.length,
            readyDatasetCount: datasets.filter(item => (
              item.state === 'ready' && item.currentSnapshot?.id
            )).length,
            seededDataClass: 'synthetic-demo',
            externalDataAcquired: false,
            networkCalls: 0,
            backgroundScheduling: false
          },
          appHash: '#/datasets'
        },
        databasePath
      };
    }
    if (definition.resource === 'dataset') {
      return {
        result: await executeDataset(definition.action, values, services),
        databasePath
      };
    }
    if (definition.resource === 'strategy') {
      return {
        result: await executeStrategy(definition.action, values, services),
        databasePath
      };
    }
    if (definition.resource === 'backtest') {
      return {
        result: await executeBacktest(definition.action, values, services),
        databasePath
      };
    }
    if (definition.resource === 'experiment') {
      return {
        result: await executeExperiment(definition.action, values, services),
        databasePath
      };
    }
    if (definition.resource === 'universe') {
      return {
        result: await executeUniverse(definition.action, values, services),
        databasePath
      };
    }
    if (definition.resource === 'portfolio') {
      return {
        result: await executePortfolioAction({
          action: definition.action,
          values,
          portfolioBacktestService: services.portfolioBacktestService
        }),
        databasePath
      };
    }
    throw new Error(`No executor is available for ${commandName(definition)}`);
  } finally {
    await server?.closeDatabase();
    if (previousDatabasePath === undefined) delete process.env.TRADING_DB_PATH;
    else process.env.TRADING_DB_PATH = previousDatabasePath;
  }
}

function errorExitCode(error) {
  if (Number.isInteger(error?.desiredExitCode)) return error.desiredExitCode;
  if ([408, 409, 422].includes(Number(error?.status))) return 2;
  return 1;
}

async function runCli(argv = [], dependencies = {}) {
  // npm consumes the conventional separator before invoking the script, while
  // some compatible package runners forward it. Accept both forms so the
  // documented command remains portable without weakening option validation.
  const normalizedArgv = argv[0] === '--' ? argv.slice(1) : argv;
  let invocation;
  let definition;
  let values = {};
  let databasePath = null;
  let databaseOpened = false;
  try {
    invocation = parseInvocation(normalizedArgv);
    definition = invocation.definition;
    values = invocation.values;
    if (definitionUsesDatabase(definition)) {
      databasePath = selectedDatabase(values);
    }
    assertSafety(definition, values);
    if (databasePath) {
      await assertSharedMutationAvailable(definition, databasePath, {
        serverStatus: dependencies.serverStatus || localServerStatus
      });
    }
    const command = commandName(definition);

    let result = rootResult(definition, values);
    if (definition.action === 'doctor' && definition.resource === 'root') {
      result = { data: await doctorReport(values, dependencies.doctorDependencies) };
    } else if (definition.action === 'smoke' && definition.resource === 'root') {
      result = { data: await smokeReport({ timeoutMs: values['timeout-ms'] }) };
    } else if (definition.resource === 'portfolio' && definition.action === 'example') {
      result = await executePortfolioAction({ action: 'example', values });
    } else if (!result) {
      databaseOpened = true;
      const execution = await executeWithDatabase(
        definition,
        values,
        dependencies.loadServer
      );
      result = execution.result;
      databasePath = execution.databasePath;
    }

    const effects = effectsFor(
      definition,
      values,
      databasePath,
      { opened: databaseOpened }
    );
    const envelope = successEnvelope({
      command,
      data: result.data,
      effects,
      appHash: result.appHash || null,
      metadata: {
        generatedAt: new Date().toISOString()
      }
    });
    return {
      exitCode: result.desiredExitCode || 0,
      output: renderOutput(envelope, values, result),
      envelope
    };
  } catch (error) {
    if (!definition && error?.definition) {
      definition = error.definition;
      values = error.cliValues || values;
      if (definitionUsesDatabase(definition)) {
        databasePath = selectedDatabase(values);
      }
    }
    const effects = definition
      ? effectsFor(definition, values, databasePath, { opened: databaseOpened })
      : null;
    const envelope = errorEnvelope({
      command: definition ? commandName(definition) : null,
      error,
      effects
    });
    return {
      exitCode: errorExitCode(error),
      output: JSON.stringify(envelope, null, values.pretty ? 2 : 0),
      envelope
    };
  }
}

module.exports = {
  effectsFor,
  errorExitCode,
  assertSharedMutationAvailable,
  definitionUsesDatabase,
  executeWithDatabase,
  renderOutput,
  renderTable,
  tableRow,
  runCli
};
