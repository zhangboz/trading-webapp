'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
  COMMANDS,
  COMMAND_MAP,
  GLOBAL_OPTIONS
} = require('./labCliRegistry');

function expectUsageError(callback, { code = 'CLI_USAGE_ERROR', message }) {
  assert.throws(callback, error => {
    assert.equal(error instanceof CliUsageError, true);
    assert.equal(error.apiCode, code);
    if (message) assert.match(error.message, message);
    return true;
  });
}

test('registry-driven parsing normalizes typed values and applies declared defaults', () => {
  // --ready is intentionally not registered for backtest.list. This assertion
  // also proves that parsing is bounded by the selected registry entry.
  expectUsageError(
    () => parseInvocation(['backtest', 'list', '--ready', 'false']),
    { message: /Unknown option for backtest\.list: --ready/ }
  );

  const invocation = parseInvocation(['backtest', 'list', '--limit', '7', '--pretty']);
  assert.equal(invocation.definition, COMMAND_MAP.get('backtest.list'));
  assert.deepEqual(
    invocation.values,
    { limit: 7, pretty: true, format: 'json' }
  );
  assert.deepEqual(
    parseInvocation(['dataset', 'list', '--ready', 'false', '--limit', '4']).values,
    { ready: false, limit: 4, format: 'json' }
  );
  assert.deepEqual(
    parseInvocation(['portfolio', 'list']).values,
    { limit: 20, format: 'json' }
  );
});

test('repeatable strategy, experiment, and comparison options retain input order', () => {
  const run = parseInvocation([
    'backtest',
    'run',
    '--strategy',
    'sma-crossover',
    '--dataset-id',
    'dataset_1',
    '--set',
    'fastPeriod=10',
    '--set',
    'slowPeriod=30',
    '--yes'
  ]);
  assert.deepEqual(run.values.set, ['fastPeriod=10', 'slowPeriod=30']);
  assert.equal(run.values.version, 'latest');
  assert.equal(run.values['starting-cash'], 10000);

  const experiment = parseInvocation([
    'experiment',
    'preview',
    '--strategy',
    'sma-crossover',
    '--dataset-id',
    'dataset_1',
    '--grid',
    'fastPeriod=5,10',
    '--grid',
    'slowPeriod=20,30'
  ]);
  assert.deepEqual(experiment.values.grid, [
    'fastPeriod=5,10',
    'slowPeriod=20,30'
  ]);

  const comparison = parseInvocation([
    'backtest',
    'compare',
    '--run-id',
    'run_1',
    '--run-id',
    'run_2'
  ]);
  assert.deepEqual(comparison.values['run-id'], ['run_1', 'run_2']);
});

test('parser rejects missing required values, unknown inputs, and duplicate scalar flags', () => {
  expectUsageError(
    () => parseInvocation(['backtest', 'show']),
    { message: /--run-id is required for backtest\.show/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'show', '--run-id']),
    { message: /Missing value for --run-id/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'list', '--limit', 'many']),
    { message: /--limit must be an integer/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'list', '--limit', '0']),
    { message: /--limit must be at least 1/ }
  );
  expectUsageError(
    () => parseInvocation(['portfolio', 'run', '--spec', '[]', '--yes']),
    { message: /--spec must be a JSON object/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'list', '--format', 'yaml']),
    { message: /--format must be one of/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'show', '--run-id', 'one', '--run-id', 'two']),
    { message: /Option --run-id may only be provided once/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'list', '--mystery']),
    { message: /Unknown option for backtest\.list: --mystery/ }
  );
  expectUsageError(
    () => parseInvocation(['unknown', 'list']),
    { code: 'CLI_UNKNOWN_RESOURCE', message: /Unknown resource: unknown/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'unknown']),
    { code: 'CLI_UNKNOWN_ACTION', message: /Unknown backtest action: unknown/ }
  );
});

test('registry constraints reject conflicting or incomplete modes before services open', () => {
  expectUsageError(
    () => parseInvocation(['strategy', 'validate']),
    { code: 'CLI_CONSTRAINT_VIOLATION', message: /Exactly one of --source, --source-file/ }
  );
  expectUsageError(
    () => parseInvocation([
      'strategy',
      'validate',
      '--source',
      'strategy one',
      '--source-file',
      'strategy.tsl'
    ]),
    { code: 'CLI_CONSTRAINT_VIOLATION', message: /cannot|Exactly one/ }
  );
  expectUsageError(
    () => parseInvocation([
      'backtest',
      'run',
      '--strategy',
      'sma-crossover',
      '--parameters',
      '{}',
      '--parameters-file',
      'parameters.json',
      '--dataset-id',
      'dataset_1',
      '--yes'
    ]),
    { code: 'CLI_CONSTRAINT_VIOLATION', message: /cannot be used together/ }
  );
  expectUsageError(
    () => parseInvocation([
      'experiment',
      'preview',
      '--spec',
      '{}',
      '--strategy',
      'sma-crossover'
    ]),
    { code: 'CLI_CONSTRAINT_VIOLATION', message: /cannot be combined/ }
  );
  expectUsageError(
    () => parseInvocation(['experiment', 'preview', '--strategy', 'sma-crossover']),
    { code: 'CLI_CONSTRAINT_VIOLATION', message: /dataset-id/ }
  );
  expectUsageError(
    () => parseInvocation(['backtest', 'compare', '--run-id', 'run_1']),
    { message: /at least 2 times/ }
  );
});

test('help and manifest are generated from the public command registry', () => {
  const generatedManifest = manifest();
  assert.equal(generatedManifest.contract, 'TradingLabCliManifest');
  assert.equal(generatedManifest.version, 1);
  assert.deepEqual(generatedManifest.outputContracts, {
    success: 'TradingLabCliResponse@1',
    error: 'TradingLabCliError@1'
  });
  assert.deepEqual(Object.keys(generatedManifest.exitCodes), ['0', '1', '2']);
  assert.equal(generatedManifest.commands.length, COMMANDS.length);

  for (const definition of COMMANDS) {
    const published = generatedManifest.commands.find(item => item.name === definition.name);
    assert.ok(published, `missing ${definition.name} from manifest`);
    assert.deepEqual(published.effects, definition.effects);
    for (const globalOption of GLOBAL_OPTIONS) {
      assert.equal(
        published.options.filter(item => item.name === globalOption.name).length,
        1,
        `${definition.name} should publish --${globalOption.name} exactly once`
      );
    }
  }

  const commandHelp = helpDocument('backtest', 'run');
  assert.equal(commandHelp.contract, 'TradingLabCliHelp');
  assert.deepEqual(commandHelp.commands.map(item => item.name), ['backtest.run']);
  const text = helpText(commandHelp);
  assert.match(text, /backtest run/);
  assert.match(text, /--strategy <string> \(required\)/);
  assert.match(text, /--set <key-value> \(repeatable\)/);

  const resourceHelp = helpDocument('portfolio');
  assert.deepEqual(
    resourceHelp.commands.map(item => item.name),
    ['portfolio.example', 'portfolio.run', 'portfolio.list', 'portfolio.show', 'portfolio.report', 'portfolio.reproduce']
  );
  assert.equal(parseInvocation([]).definition.name, 'help');
  assert.deepEqual(parseInvocation(['help', 'backtest', 'run']).values, {
    format: 'json',
    resource: 'backtest',
    action: 'run'
  });
  assert.deepEqual(parseInvocation(['help', 'doctor']).values, {
    format: 'json',
    resource: 'root',
    action: 'doctor'
  });
  assert.deepEqual(parseInvocation(['doctor', '--help']).values, {
    format: 'json',
    resource: 'root',
    action: 'doctor'
  });
  expectUsageError(
    () => parseInvocation(['backtest', 'list', '--help', '--mystery']),
    { message: /Unknown option for backtest\.list: --mystery/ }
  );
  assert.ok(
    generatedManifest.commands
      .find(item => item.name === 'strategy.validate')
      .constraints.some(item => item.type === 'exactlyOne')
  );
});

test('safety gates require confirmation for mutations and explicit network opt-in', () => {
  const readOnly = COMMAND_MAP.get('backtest.show');
  assert.doesNotThrow(() => assertSafety(readOnly, {}));

  const mutation = COMMAND_MAP.get('backtest.run');
  expectUsageError(
    () => assertSafety(mutation, {}),
    {
      code: 'CLI_CONFIRMATION_REQUIRED',
      message: /rerun with --yes/
    }
  );
  assert.doesNotThrow(() => assertSafety(mutation, { yes: true }));

  const networkMutation = COMMAND_MAP.get('dataset.tiingo-ingest');
  expectUsageError(
    () => assertSafety(networkMutation, { yes: true }),
    {
      code: 'CLI_NETWORK_OPT_IN_REQUIRED',
      message: /--allow-network and --yes/
    }
  );
  expectUsageError(
    () => assertSafety(networkMutation, { 'allow-network': true }),
    {
      code: 'CLI_CONFIRMATION_REQUIRED',
      message: /rerun with --yes/
    }
  );
  assert.doesNotThrow(() => assertSafety(networkMutation, {
    yes: true,
    'allow-network': true
  }));

  // Conditional actions make their provider-specific network decision at
  // execution time rather than blocking cache/CSV work in the generic gate.
  assert.doesNotThrow(() => assertSafety(
    COMMAND_MAP.get('dataset.preview'),
    { yes: true }
  ));
});

test('success and error envelopes implement the v1 machine contracts', () => {
  assert.deepEqual(successEnvelope({
    command: 'backtest.show',
    data: { run: { id: 'run_1' } },
    effects: { database: 'read-only' },
    appHash: '#/strategies?run=run_1',
    metadata: { elapsedMs: 12 }
  }), {
    contract: 'TradingLabCliResponse',
    version: 1,
    ok: true,
    command: 'backtest.show',
    effects: { database: 'read-only' },
    appHash: '#/strategies?run=run_1',
    metadata: { elapsedMs: 12 },
    data: { run: { id: 'run_1' } }
  });

  const failure = new CliUsageError(
    'Choose exactly one dataset',
    'DATASET_SELECTION_AMBIGUOUS',
    { candidates: ['dataset_1', 'dataset_2'] }
  );
  assert.deepEqual(errorEnvelope({
    command: 'dataset.resolve',
    effects: { databaseOpened: false },
    error: failure
  }), {
    contract: 'TradingLabCliError',
    version: 1,
    ok: false,
    command: 'dataset.resolve',
    effects: { databaseOpened: false },
    error: {
      code: 'DATASET_SELECTION_AMBIGUOUS',
      message: 'Choose exactly one dataset',
      details: { candidates: ['dataset_1', 'dataset_2'] }
    }
  });

  assert.deepEqual(errorEnvelope({ error: new Error('boom') }), {
    contract: 'TradingLabCliError',
    version: 1,
    ok: false,
    error: {
      code: 'CLI_OPERATION_FAILED',
      message: 'boom'
    }
  });
});
