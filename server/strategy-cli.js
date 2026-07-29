'use strict';

const fs = require('fs');
const path = require('path');

const COMMANDS = new Set(['validate', 'save', 'list', 'show', 'run', 'report', 'reproduce']);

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
  if (!COMMANDS.has(command)) {
    throw new Error(`Command must be one of: ${[...COMMANDS].join(', ')}`);
  }
  return { command, values: parseFlags(argv.slice(1)) };
}

function requireOnly(values, allowed) {
  const unknown = Object.keys(values).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`Unknown option(s): ${unknown.map(key => `--${key}`).join(', ')}`);
}

function sourceFrom(values) {
  if (values.source && values['source-file']) throw new Error('Use either --source or --source-file, not both');
  if (values.source) return values.source;
  if (values['source-file']) return fs.readFileSync(path.resolve(values['source-file']), 'utf8');
  throw new Error('--source or --source-file is required');
}

function parametersFrom(values) {
  if (!values.parameters) return {};
  try {
    const parameters = JSON.parse(values.parameters);
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error('not object');
    return parameters;
  } catch {
    throw new Error('--parameters must be a valid JSON object');
  }
}

function runInput(values) {
  return {
    strategyId: values.strategy,
    strategyVersion: values.version,
    marketDataSnapshotId: values['snapshot-id'],
    symbol: values.symbol,
    startDate: values.from,
    endDate: values.to,
    timeframe: values.timeframe || '1d',
    startingCash: values['starting-cash'] ?? 10000,
    parameters: parametersFrom(values)
  };
}

function compactRun(run) {
  return {
    contract: 'BacktestCliRun',
    version: 1,
    runId: run.id,
    state: run.state,
    strategy: run.strategy,
    symbol: run.symbol,
    timeframe: run.timeframe,
    dateRange: run.dateRange,
    data: {
      source: run.data.source,
      datasetId: run.data.datasetId,
      snapshotId: run.data.snapshot?.id,
      snapshotHash: run.data.snapshot?.hash,
      barCount: run.data.provenance?.barCount,
      firstTimestamp: run.data.provenance?.firstTimestamp,
      lastTimestamp: run.data.provenance?.lastTimestamp
    },
    metrics: run.metrics,
    failure: run.failure,
    reportEndpoint: `/api/backtests/${run.id}/report`
  };
}

async function main() {
  let serverModule;
  try {
    const { command, values } = parseCommand(process.argv.slice(2));
    serverModule = require('./index');
    await serverModule.initDB({ silent: true });
    const service = serverModule.getBacktestService();
    let output;

    if (command === 'validate') {
      requireOnly(values, ['source', 'source-file']);
      const result = service.validateSource(sourceFrom(values));
      output = {
        ok: result.ok,
        language: result.language,
        languageVersion: result.languageVersion,
        sourceHash: result.sourceHash,
        astHash: result.astHash,
        parameterSchema: result.parameterSchema,
        diagnostics: result.diagnostics
      };
      if (!result.ok) process.exitCode = 2;
    } else if (command === 'save') {
      requireOnly(values, ['source', 'source-file']);
      output = service.createStrategyVersion({ source: sourceFrom(values) });
    } else if (command === 'list') {
      requireOnly(values, []);
      output = { strategies: service.listStrategies() };
    } else if (command === 'show') {
      requireOnly(values, ['strategy', 'version']);
      output = values.version
        ? { strategy: service.getStrategyVersion(values.strategy, Number(values.version)) }
        : { strategy: service.getStrategy(values.strategy) };
    } else if (command === 'run') {
      requireOnly(values, ['strategy', 'version', 'snapshot-id', 'symbol', 'from', 'to', 'timeframe', 'starting-cash', 'parameters']);
      output = compactRun(service.runSavedStrategy(runInput(values)));
      if (output.state !== 'completed') process.exitCode = 2;
    } else if (command === 'report') {
      requireOnly(values, ['run-id', 'format']);
      const run = service.getRun(values['run-id']);
      if (!run.report) throw new Error(`Report is unavailable for run state ${run.state}`);
      if ((values.format || 'json') === 'markdown') {
        process.stdout.write(`${run.report.markdown}\n`);
        return;
      }
      if ((values.format || 'json') !== 'json') throw new Error('--format must be json or markdown');
      output = { report: run.report };
    } else if (command === 'reproduce') {
      requireOnly(values, ['run-id']);
      output = compactRun(service.reproduceRun(values['run-id']));
      if (output.state !== 'completed') process.exitCode = 2;
    }

    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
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

module.exports = { compactRun, parametersFrom, parseCommand, parseFlags, runInput, sourceFrom };
