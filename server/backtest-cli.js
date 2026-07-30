'use strict';

function parseArguments(argv) {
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

  const known = new Set([
    'strategy', 'strategy-version', 'symbol', 'from', 'to', 'timeframe',
    'starting-cash', 'parameters', 'fast-period', 'slow-period', 'snapshot-id'
  ]);
  const unknown = Object.keys(values).filter(key => !known.has(key));
  if (unknown.length) throw new Error(`Unknown option(s): ${unknown.map(key => `--${key}`).join(', ')}`);

  let parameters = {};
  if (values.parameters) {
    try {
      parameters = JSON.parse(values.parameters);
    } catch {
      throw new Error('--parameters must be a valid JSON object');
    }
  }
  if (values['fast-period'] != null) parameters.fastPeriod = values['fast-period'];
  if (values['slow-period'] != null) parameters.slowPeriod = values['slow-period'];

  return {
    strategy: {
      id: values.strategy,
      version: values['strategy-version'] ?? 1,
      parameters
    },
    marketDataSnapshotId: values['snapshot-id'],
    symbol: values.symbol,
    startDate: values.from,
    endDate: values.to,
    timeframe: values.timeframe || (values['snapshot-id'] ? undefined : '1d'),
    startingCash: values['starting-cash'] ?? 10000
  };
}

async function main() {
  let serverModule;
  try {
    const input = parseArguments(process.argv.slice(2));
    serverModule = require('./index');
    await serverModule.initDB({ silent: true });
    const service = serverModule.getBacktestService();
    const run = input.marketDataSnapshotId
      ? service.runSavedStrategy({
        strategyId: input.strategy.id,
        strategyVersion: input.strategy.version,
        parameters: input.strategy.parameters,
        marketDataSnapshotId: input.marketDataSnapshotId,
        symbol: input.symbol,
        startDate: input.startDate,
        endDate: input.endDate,
        timeframe: input.timeframe,
        startingCash: input.startingCash
      })
      : service.runBacktest(input);
    const summary = {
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
        normalizedSchemaVersion: run.data.provenance?.normalizedSchemaVersion,
        barCount: run.data.provenance?.barCount,
        firstTimestamp: run.data.provenance?.firstTimestamp,
        lastTimestamp: run.data.provenance?.lastTimestamp
      },
      metrics: run.metrics,
      failure: run.failure,
      reportEndpoint: `/api/backtests/${run.id}/report`
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (run.state !== 'completed') process.exitCode = 2;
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

module.exports = { parseArguments };
