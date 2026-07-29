'use strict';

const fs = require('fs');
const path = require('path');
const { capabilityManifest } = require('./strategyRegistry');

const COMMANDS = new Set([
  'capabilities', 'preview', 'create', 'run', 'list', 'status', 'cancel',
  'results', 'evaluations', 'evaluation', 'report', 'compare', 'snapshot-verify',
  'reproduce', 'evaluation-reproduce'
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

function jsonValue(value, label) {
  try { return JSON.parse(value); } catch { throw new Error(`${label} must be valid JSON`); }
}

function specFrom(values) {
  if (values.spec && values['spec-file']) throw new Error('Use either --spec or --spec-file, not both');
  if (values.spec) return jsonValue(values.spec, '--spec');
  if (values['spec-file']) return jsonValue(fs.readFileSync(path.resolve(values['spec-file']), 'utf8'), '--spec-file');
  throw new Error('--spec or --spec-file is required');
}

function booleanValue(value, fallback = false) {
  if (value == null) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('Boolean options must be true or false');
}

function compactExperiment(experiment) {
  return {
    experimentId: experiment.id,
    state: experiment.state,
    specId: experiment.specId,
    specHash: experiment.specHash,
    progress: experiment.progress,
    reproductionOf: experiment.reproductionOf,
    failure: experiment.failure,
    resultEndpoint: `/api/experiments/${experiment.id}`,
    reportEndpoint: `/api/experiments/${experiment.id}/report`
  };
}

async function main() {
  let serverModule;
  try {
    const { command, values } = parseCommand(process.argv.slice(2));
    serverModule = require('./index');
    await serverModule.initDB({ silent: true });
    const experiments = serverModule.getExperimentService();
    const backtests = serverModule.getBacktestService();
    const datasets = serverModule.getMarketDatasetService();
    let output;

    if (command === 'capabilities') {
      requireOnly(values, []);
      output = capabilityManifest();
    } else if (command === 'preview') {
      requireOnly(values, ['spec', 'spec-file']);
      output = experiments.previewExperiment(specFrom(values));
    } else if (command === 'create' || command === 'run') {
      requireOnly(values, ['spec', 'spec-file', 'timeout-ms']);
      const created = experiments.createExperiment(specFrom(values));
      output = command === 'run'
        ? await experiments.waitForExperiment(created.id, { timeoutMs: Number(values['timeout-ms'] || 120000) })
        : compactExperiment(created);
      if (command === 'run' && output.state !== 'completed') process.exitCode = 2;
    } else if (command === 'list') {
      requireOnly(values, ['limit', 'state']);
      output = { experiments: experiments.listExperiments({ limit: values.limit, state: values.state || null }) };
    } else if (command === 'status') {
      requireOnly(values, ['experiment-id']);
      output = compactExperiment(experiments.getExperimentStatus(values['experiment-id']));
    } else if (command === 'cancel') {
      requireOnly(values, ['experiment-id']);
      output = compactExperiment(experiments.cancelExperiment(values['experiment-id']));
    } else if (command === 'results') {
      requireOnly(values, ['experiment-id']);
      output = experiments.getExperiment(values['experiment-id'], { includeResult: true });
    } else if (command === 'evaluations') {
      requireOnly(values, ['experiment-id', 'page', 'limit', 'role', 'fold']);
      output = experiments.listEvaluationSummaries(values['experiment-id'], {
        page: values.page || 1,
        limit: values.limit || 25,
        role: values.role || null,
        fold: values.fold || null
      });
    } else if (command === 'evaluation') {
      requireOnly(values, ['experiment-id', 'evaluation-id']);
      output = experiments.getEvaluation(values['experiment-id'], values['evaluation-id']);
    } else if (command === 'report') {
      requireOnly(values, ['experiment-id', 'format']);
      const report = experiments.getExperimentReport(values['experiment-id']);
      if ((values.format || 'json') === 'markdown') {
        process.stdout.write(`${report.markdown}\n`);
        return;
      }
      if ((values.format || 'json') !== 'json') throw new Error('--format must be json or markdown');
      output = { report };
    } else if (command === 'compare') {
      requireOnly(values, ['experiment-ids']);
      output = experiments.compareExperiments(jsonValue(values['experiment-ids'], '--experiment-ids'));
    } else if (command === 'snapshot-verify') {
      requireOnly(values, ['snapshot-id']);
      const dataset = datasets.datasetForSnapshot(values['snapshot-id']);
      output = dataset
        ? datasets.verifySnapshot(dataset.id, values['snapshot-id'])
        : backtests.verifyMarketDataSnapshot(values['snapshot-id']);
    } else if (command === 'reproduce') {
      requireOnly(values, ['experiment-id', 'wait', 'timeout-ms']);
      const created = experiments.reproduceExperiment(values['experiment-id']);
      output = booleanValue(values.wait)
        ? await experiments.waitForExperiment(created.id, { timeoutMs: Number(values['timeout-ms'] || 120000) })
        : compactExperiment(created);
    } else if (command === 'evaluation-reproduce') {
      requireOnly(values, ['experiment-id', 'evaluation-id']);
      output = { run: experiments.reproduceEvaluation(values['experiment-id'], values['evaluation-id']) };
    }
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: {
      code: error.apiCode || 'CLI_INPUT_ERROR',
      message: error.message,
      ...(error.details ? { details: error.details } : {})
    } })}\n`);
    process.exitCode = 1;
  } finally {
    await serverModule?.closeDatabase();
  }
}

if (require.main === module) main();

module.exports = { booleanValue, compactExperiment, parseCommand, parseFlags, specFrom };
