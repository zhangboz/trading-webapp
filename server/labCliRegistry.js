'use strict';

const GLOBAL_OPTIONS = [
  { name: 'db', type: 'path', description: 'Use an explicit database file instead of the app database.' },
  { name: 'catalog-db', type: 'path', description: 'Read immutable market-data catalog records from another database while keeping research writes in --db.' },
  { name: 'format', type: 'string', choices: ['json', 'table', 'markdown', 'html', 'text'], default: 'json', description: 'Select the output renderer.' },
  { name: 'pretty', type: 'boolean', description: 'Pretty-print JSON output.' },
  { name: 'yes', type: 'boolean', description: 'Confirm a persistent mutation.' },
  { name: 'allow-network', type: 'boolean', description: 'Allow an explicitly network-capable provider action.' }
];

const option = (name, type = 'string', settings = {}) => ({ name, type, ...settings });
const stringOption = (name, settings = {}) => option(name, 'string', settings);
const integerOption = (name, settings = {}) => option(name, 'integer', settings);
const numberOption = (name, settings = {}) => option(name, 'number', settings);
const booleanOption = (name, settings = {}) => option(name, 'boolean', settings);
const pathOption = (name, settings = {}) => option(name, 'path', settings);
const jsonOption = (name, settings = {}) => option(name, 'json', {
  shape: 'object',
  ...settings
});

const datasetSelectorOptions = [
  stringOption('dataset-id'),
  stringOption('snapshot-id'),
  stringOption('symbol'),
  stringOption('timeframe', { choices: ['1d', '1m'] }),
  stringOption('source-kind'),
  stringOption('dataset-name')
];

const DATASET_SELECTOR_NAMES = datasetSelectorOptions.map(item => item.name);
const universeSelectorOptions = [
  stringOption('universe-id'),
  stringOption('universe-snapshot-id')
];
const UNIVERSE_SELECTOR_NAMES = universeSelectorOptions.map(item => item.name);

const strategySelectorOptions = [
  stringOption('strategy', { required: true }),
  stringOption('version', { default: 'latest' })
];

const datasetIngestionOptions = [
  stringOption('provider', { required: true }),
  stringOption('symbol', { required: true }),
  stringOption('timeframe', { required: true, choices: ['1d', '1m'] }),
  stringOption('from', { required: true }),
  stringOption('to', { required: true }),
  stringOption('adjustment-status', { required: true }),
  pathOption('csv-file'),
  pathOption('provenance-manifest'),
  stringOption('name')
];

const experimentSpecOptions = [
  jsonOption('spec'),
  pathOption('spec-file'),
  ...datasetSelectorOptions,
  ...universeSelectorOptions,
  stringOption('strategy'),
  stringOption('version', { default: 'latest' }),
  stringOption('type', { choices: ['parameter-sweep', 'walk-forward', 'panel-walk-forward'] }),
  stringOption('objective', { choices: ['total-return', 'excess-return', 'sharpe-ratio', 'calmar-ratio'] }),
  stringOption('hypothesis'),
  stringOption('decision-rule'),
  stringOption('cash-proxy', { choices: ['zero', 'BIL'] }),
  numberOption('starting-cash', { minimum: 100, maximum: 1000000000 }),
  option('grid', 'grid', { repeatable: true }),
  stringOption('walk-mode', { choices: ['rolling', 'expanding'] }),
  integerOption('training-bars', { minimum: 2 }),
  integerOption('validation-bars', { minimum: 2 }),
  integerOption('step-bars', { minimum: 2 }),
  integerOption('locked-test-bars', { minimum: 0 }),
  stringOption('selection-profile', { choices: ['baseline', 'conservative'] }),
  stringOption('stress-profile', { choices: ['baseline', 'conservative'] })
];

const guidedExperimentOptionNames = [
  ...DATASET_SELECTOR_NAMES,
  ...UNIVERSE_SELECTOR_NAMES,
  'strategy',
  'version',
  'type',
  'objective',
  'hypothesis',
  'decision-rule',
  'cash-proxy',
  'starting-cash',
  'grid',
  'walk-mode',
  'training-bars',
  'validation-bars',
  'step-bars',
  'locked-test-bars',
  'selection-profile',
  'stress-profile'
];

const datasetSelectionConstraint = {
  type: 'atLeastOne',
  options: DATASET_SELECTOR_NAMES,
  description: 'Select data with --dataset-id, --snapshot-id, or enough human-facing dataset filters.'
};

const parameterInputConstraint = {
  type: 'atMostOne',
  options: ['parameters', 'parameters-file'],
  description: 'Use at most one JSON parameter input; repeatable --set values may be added separately.'
};

const experimentInputConstraints = [
  {
    type: 'atMostOne',
    options: ['spec', 'spec-file'],
    description: 'Use at most one complete experiment spec input.'
  },
  {
    type: 'conflicts',
    left: ['spec', 'spec-file'],
    right: guidedExperimentOptionNames,
    explicit: true,
    description: 'Complete spec input cannot be mixed with guided experiment flags.'
  },
  {
    type: 'unlessAnyRequireAny',
    unless: ['spec', 'spec-file'],
    options: ['strategy'],
    description: 'Guided experiment input requires --strategy.'
  },
  {
    type: 'unlessAnyRequireAny',
    unless: ['spec', 'spec-file'],
    options: [...DATASET_SELECTOR_NAMES, ...UNIVERSE_SELECTOR_NAMES],
    description: 'Guided experiment input requires a dataset selector or a named universe selector.'
  },
  {
    type: 'conflicts',
    left: DATASET_SELECTOR_NAMES,
    right: UNIVERSE_SELECTOR_NAMES,
    description: 'Choose either one dataset or one named universe, not both.'
  }
];

function command(resource, action, description, options = [], effects = {}, constraints = []) {
  return {
    resource,
    action,
    name: resource === 'root' ? action : `${resource}.${action}`,
    description,
    options,
    effects: {
      persistentMutation: false,
      networkAccess: 'never',
      ...effects
    },
    constraints
  };
}

const COMMANDS = [
  command('root', 'help', 'Show side-effect-free command help.', [
    stringOption('resource'),
    stringOption('action')
  ]),
  command('root', 'manifest', 'Emit the complete machine-readable CLI command manifest.'),
  command('root', 'doctor', 'Inspect local readiness without opening the database or exposing secrets.'),
  command('root', 'version', 'Emit the Trading Lab CLI and package version.'),
  command('root', 'smoke', 'Run an isolated offline validate/run/report/reproduce acceptance journey.', [
    integerOption('timeout-ms', { default: 120000, minimum: 1 })
  ]),
  command(
    'root',
    'bootstrap',
    'Initialize schemas, built-in strategies, and deterministic demo data without network or background scheduling.',
    [],
    { persistentMutation: true }
  ),

  command('dataset', 'capabilities', 'Describe market-data provider capabilities.'),
  command('dataset', 'resolve', 'Resolve exactly one ready dataset and immutable snapshot.', [
    stringOption('dataset-id'),
    stringOption('snapshot-id'),
    stringOption('symbol'),
    stringOption('timeframe', { choices: ['1d', '1m'] }),
    stringOption('source-kind'),
    stringOption('dataset-name')
  ], {}, [datasetSelectionConstraint]),
  command('dataset', 'preview', 'Preview and validate an ingestion without creating a dataset.', datasetIngestionOptions, {
    persistentMutation: true,
    networkAccess: 'conditional'
  }),
  command('dataset', 'import', 'Persist a valid ingestion preview.', [
    stringOption('preview-id', { required: true }),
    stringOption('name')
  ], { persistentMutation: true }),
  command('dataset', 'ingest', 'Preview and persist a dataset in one command.', datasetIngestionOptions, {
    persistentMutation: true,
    networkAccess: 'conditional'
  }),
  command('dataset', 'list', 'List datasets with bounded filters.', [
    integerOption('limit', { default: 100, minimum: 1, maximum: 200 }),
    stringOption('provider-kind'),
    stringOption('source-kind'),
    stringOption('symbol'),
    stringOption('timeframe', { choices: ['1d', '1m'] }),
    booleanOption('ready')
  ]),
  command('dataset', 'status', 'Get compact dataset status.', [
    stringOption('dataset-id', { required: true }),
    booleanOption('revisions')
  ]),
  command('dataset', 'details', 'Get dataset detail and revision history.', [
    stringOption('dataset-id', { required: true })
  ]),
  command('dataset', 'quality', 'Get a dataset quality report.', [
    stringOption('dataset-id', { required: true }),
    stringOption('revision-id')
  ]),
  command('dataset', 'snapshots', 'List immutable snapshots for a dataset.', [
    stringOption('dataset-id', { required: true })
  ]),
  command('dataset', 'snapshot-create', 'Create or resolve the current immutable snapshot.', [
    stringOption('dataset-id', { required: true })
  ], { persistentMutation: true }),
  command('dataset', 'snapshot-verify', 'Verify an immutable snapshot against its dataset.', [
    stringOption('dataset-id', { required: true }),
    stringOption('snapshot-id')
  ]),
  command('dataset', 'refresh-preview', 'Preview a dataset refresh.', [
    stringOption('dataset-id', { required: true }),
    stringOption('from'),
    stringOption('to'),
    stringOption('adjustment-status'),
    pathOption('csv-file'),
    pathOption('provenance-manifest')
  ], { persistentMutation: true, networkAccess: 'conditional' }),
  command('dataset', 'refresh', 'Persist a previously reviewed refresh preview.', [
    stringOption('dataset-id', { required: true }),
    stringOption('preview-id', { required: true }),
    stringOption('name')
  ], { persistentMutation: true }),
  command('dataset', 'tiingo-cache-status', 'Inspect the local Tiingo cache without network access.'),
  command('dataset', 'tiingo-budget-status', 'Inspect local Tiingo request budgets without network access.'),
  command('dataset', 'tiingo-cache-list', 'List locally cached Tiingo symbols.'),
  command('dataset', 'tiingo-estimate', 'Estimate cache and network work without making a request.', [
    stringOption('symbol', { required: true }),
    stringOption('from'),
    stringOption('to'),
    stringOption('mode', { choices: ['cache-first', 'cache-only', 'refresh-tail', 'force-revalidate'] }),
    integerOption('tail-sessions')
  ]),
  command('dataset', 'tiingo-cache-only', 'Create a dataset strictly from cached Tiingo coverage.', [
    stringOption('symbol', { required: true }),
    stringOption('from'),
    stringOption('to'),
    stringOption('adjustment-status'),
    stringOption('name'),
    integerOption('tail-sessions')
  ], { persistentMutation: true }),
  ...['tiingo-ingest', 'tiingo-refresh-tail', 'tiingo-force-revalidate'].map(action => command(
    'dataset',
    action,
    'Acquire Tiingo data through the guarded cache and persist a dataset revision.',
    [
      stringOption('symbol', { required: true }),
      stringOption('from'),
      stringOption('to'),
      stringOption('adjustment-status'),
      stringOption('name'),
      integerOption('tail-sessions')
    ],
    { persistentMutation: true, networkAccess: 'possible' }
  )),
  command('dataset', 'tiingo-cache-verify', 'Verify cache and optional snapshot integrity.', [
    stringOption('symbol'),
    stringOption('dataset-id'),
    stringOption('snapshot-id')
  ]),
  command('dataset', 'tiingo-report', 'Return a sanitized acquisition report.', [
    integerOption('limit', { default: 100, minimum: 1, maximum: 1000 })
  ]),

  command('universe', 'list', 'List named universe definitions, immutable snapshots, and recent acquisition state.', [
    integerOption('limit', { default: 20, minimum: 1, maximum: 100 })
  ]),
  command('universe', 'show', 'Show one universe definition, snapshot, or acquisition record.', [
    stringOption('universe-id'),
    stringOption('snapshot-id'),
    stringOption('acquisition-id')
  ], {}, [{
    type: 'exactlyOne',
    options: ['universe-id', 'snapshot-id', 'acquisition-id'],
    description: 'Select exactly one universe definition, immutable snapshot, or acquisition.'
  }]),
  command('universe', 'plan', 'Estimate a guarded, resumable Tiingo acquisition without contacting the provider.', [
    stringOption('universe-id', { default: 'cross-asset-etf-core-v1' }),
    stringOption('from', { required: true }),
    stringOption('to', { required: true }),
    stringOption('mode', { choices: ['cache-first', 'cache-only', 'refresh-tail', 'force-revalidate'], default: 'cache-first' }),
    booleanOption('include-support', { default: true })
  ], { persistentMutation: true }),
  command('universe', 'acquire', 'Run or resume a reviewed universe acquisition plan serially.', [
    stringOption('plan-id', { required: true })
  ], { persistentMutation: true, networkAccess: 'possible' }),
  command('universe', 'verify', 'Verify every member of an immutable universe snapshot.', [
    stringOption('snapshot-id', { required: true })
  ]),

  command('strategy', 'validate', 'Compile strategy source without saving it.', [
    stringOption('source'),
    pathOption('source-file')
  ], {}, [{
    type: 'exactlyOne',
    options: ['source', 'source-file'],
    description: 'Provide exactly one strategy source input.'
  }]),
  command('strategy', 'save', 'Validate and save an immutable strategy version.', [
    stringOption('source'),
    pathOption('source-file')
  ], { persistentMutation: true }, [{
    type: 'exactlyOne',
    options: ['source', 'source-file'],
    description: 'Provide exactly one strategy source input.'
  }]),
  command('strategy', 'list', 'List saved strategies.'),
  command('strategy', 'show', 'Show a strategy and optional immutable version.', [
    ...strategySelectorOptions
  ]),
  command('strategy', 'run', 'Compatibility alias for backtest run.', [
    ...strategySelectorOptions,
    ...datasetSelectorOptions,
    numberOption('starting-cash', { default: 10000, minimum: 100, maximum: 1000000000 }),
    stringOption('from'),
    stringOption('to'),
    option('set', 'key-value', { repeatable: true }),
    jsonOption('parameters'),
    pathOption('parameters-file')
  ], { persistentMutation: true }, [
    datasetSelectionConstraint,
    parameterInputConstraint
  ]),
  command('strategy', 'report', 'Compatibility alias for backtest report.', [
    stringOption('run-id', { required: true })
  ]),
  command('strategy', 'reproduce', 'Compatibility alias for backtest reproduce.', [
    stringOption('run-id', { required: true })
  ], { persistentMutation: true }),

  command('backtest', 'run', 'Run a saved strategy against one resolved immutable snapshot.', [
    ...strategySelectorOptions,
    ...datasetSelectorOptions,
    numberOption('starting-cash', { default: 10000, minimum: 100, maximum: 1000000000 }),
    stringOption('from'),
    stringOption('to'),
    option('set', 'key-value', { repeatable: true }),
    jsonOption('parameters'),
    pathOption('parameters-file')
  ], { persistentMutation: true }, [
    datasetSelectionConstraint,
    parameterInputConstraint
  ]),
  command('backtest', 'list', 'List recent durable backtests.', [
    integerOption('limit', { default: 20, minimum: 1, maximum: 100 }),
    stringOption('state'),
    stringOption('strategy'),
    stringOption('symbol'),
    stringOption('dataset-id')
  ]),
  command('backtest', 'show', 'Show one durable backtest and its compact research conclusion.', [
    stringOption('run-id', { required: true })
  ]),
  command('backtest', 'report', 'Return the complete structured or Markdown report.', [
    stringOption('run-id', { required: true })
  ]),
  command('backtest', 'compare', 'Compare two or more durable backtests without investment recommendations.', [
    stringOption('run-id', { required: true, repeatable: true, minimumItems: 2, maximumItems: 10 })
  ]),
  command('backtest', 'reproduce', 'Create an exact reproduction of a durable backtest.', [
    stringOption('run-id', { required: true })
  ], { persistentMutation: true }),

  command('experiment', 'capabilities', 'Describe Trading DSL and experiment capabilities.'),
  command(
    'experiment',
    'preview',
    'Validate and preview an experiment workload.',
    experimentSpecOptions,
    {},
    experimentInputConstraints
  ),
  command('experiment', 'create', 'Persist and queue an experiment.', [
    ...experimentSpecOptions,
    integerOption('timeout-ms', { minimum: 1 })
  ], { persistentMutation: true }, experimentInputConstraints),
  command('experiment', 'run', 'Persist an experiment and wait for a terminal result.', [
    ...experimentSpecOptions,
    integerOption('timeout-ms', { default: 120000, minimum: 1 })
  ], { persistentMutation: true }, experimentInputConstraints),
  command('experiment', 'list', 'List durable experiments.', [
    integerOption('limit', { default: 20, minimum: 1, maximum: 100 }),
    stringOption('state')
  ]),
  command('experiment', 'status', 'Get compact experiment status.', [
    stringOption('experiment-id', { required: true })
  ]),
  command('experiment', 'cancel', 'Request cooperative experiment cancellation.', [
    stringOption('experiment-id', { required: true })
  ], { persistentMutation: true }),
  command('experiment', 'results', 'Get a completed experiment result.', [
    stringOption('experiment-id', { required: true })
  ]),
  command('experiment', 'evaluations', 'Page bounded experiment evaluation summaries.', [
    stringOption('experiment-id', { required: true }),
    integerOption('page', { default: 1, minimum: 1 }),
    integerOption('limit', { default: 25, minimum: 1, maximum: 100 }),
    stringOption('role'),
    integerOption('fold')
  ]),
  command('experiment', 'evaluation', 'Get one experiment child evaluation.', [
    stringOption('experiment-id', { required: true }),
    stringOption('evaluation-id', { required: true })
  ]),
  command('experiment', 'report', 'Return a structured or Markdown experiment report.', [
    stringOption('experiment-id', { required: true })
  ]),
  command('experiment', 'compare', 'Compare completed experiments.', [
    stringOption('experiment-id', { required: true, repeatable: true, minimumItems: 2, maximumItems: 10 })
  ]),
  command('experiment', 'snapshot-verify', 'Verify the immutable experiment snapshot.', [
    stringOption('snapshot-id', { required: true })
  ]),
  command('experiment', 'reproduce', 'Queue an exact experiment reproduction.', [
    stringOption('experiment-id', { required: true }),
    booleanOption('wait'),
    integerOption('timeout-ms', { default: 120000, minimum: 1 })
  ], { persistentMutation: true }),
  command('experiment', 'evaluation-reproduce', 'Reproduce one child evaluation as a backtest.', [
    stringOption('experiment-id', { required: true }),
    stringOption('evaluation-id', { required: true })
  ], { persistentMutation: true }),

  command('portfolio', 'example', 'Emit a deterministic scheduled-allocation example spec.'),
  command('portfolio', 'run', 'Run a portfolio rotation spec.', [
    jsonOption('spec'),
    pathOption('spec-file')
  ], { persistentMutation: true }, [{
    type: 'exactlyOne',
    options: ['spec', 'spec-file'],
    description: 'Provide exactly one portfolio spec input.'
  }]),
  command('portfolio', 'list', 'List recent portfolio rotation runs.', [
    integerOption('limit', { default: 20, minimum: 1, maximum: 100 })
  ]),
  command('portfolio', 'show', 'Show one portfolio rotation run.', [
    stringOption('run-id', { required: true })
  ]),
  command('portfolio', 'report', 'Return a structured or Markdown portfolio report.', [
    stringOption('run-id', { required: true })
  ]),
  command('portfolio', 'reproduce', 'Create an exact portfolio rotation reproduction.', [
    stringOption('run-id', { required: true })
  ], { persistentMutation: true })
];

const COMMAND_MAP = new Map(COMMANDS.map(item => [item.name, item]));

function publicOption(definition) {
  const { description, ...rest } = definition;
  return { ...rest, description: description || '' };
}

function publicCommand(definition) {
  return {
    name: definition.name,
    resource: definition.resource,
    action: definition.action,
    description: definition.description,
    effects: definition.effects,
    constraints: definition.constraints,
    options: [...definition.options, ...GLOBAL_OPTIONS]
      .filter((item, index, items) => items.findIndex(candidate => candidate.name === item.name) === index)
      .map(publicOption)
  };
}

function commandManifest() {
  return {
    contract: 'TradingLabCliManifest',
    version: 1,
    executable: 'npm --silent run lab --',
    outputContracts: {
      success: 'TradingLabCliResponse@1',
      error: 'TradingLabCliError@1'
    },
    exitCodes: {
      0: 'successful command',
      1: 'usage, confirmation, or service failure',
      2: 'valid domain rejection or non-completed result'
    },
    commands: COMMANDS.map(publicCommand)
  };
}

module.exports = {
  COMMANDS,
  COMMAND_MAP,
  GLOBAL_OPTIONS,
  commandManifest,
  publicCommand
};
