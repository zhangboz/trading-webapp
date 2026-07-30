'use strict';

const { COMMANDS, COMMAND_MAP, GLOBAL_OPTIONS, commandManifest, publicCommand } = require('./labCliRegistry');

class CliUsageError extends Error {
  constructor(message, code = 'CLI_USAGE_ERROR', details = null) {
    super(message);
    this.name = 'CliUsageError';
    this.apiCode = code;
    this.details = details;
  }
}

function optionMapFor(definition) {
  const options = [...definition.options, ...GLOBAL_OPTIONS];
  return new Map(options.map(item => [item.name, item]));
}

function normalizeBoolean(value, name) {
  if (value === true || value === false) return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new CliUsageError(`--${name} must be true or false`);
}

function normalizeOptionValue(definition, value) {
  if (definition.type === 'boolean') return normalizeBoolean(value, definition.name);
  if (definition.type === 'integer') {
    const normalized = Number(value);
    if (!Number.isInteger(normalized)) throw new CliUsageError(`--${definition.name} must be an integer`);
    if (definition.minimum != null && normalized < definition.minimum) {
      throw new CliUsageError(`--${definition.name} must be at least ${definition.minimum}`);
    }
    if (definition.maximum != null && normalized > definition.maximum) {
      throw new CliUsageError(`--${definition.name} must be at most ${definition.maximum}`);
    }
    return normalized;
  }
  if (definition.type === 'number') {
    const normalized = Number(value);
    if (!Number.isFinite(normalized)) throw new CliUsageError(`--${definition.name} must be a finite number`);
    if (definition.minimum != null && normalized < definition.minimum) {
      throw new CliUsageError(`--${definition.name} must be at least ${definition.minimum}`);
    }
    if (definition.maximum != null && normalized > definition.maximum) {
      throw new CliUsageError(`--${definition.name} must be at most ${definition.maximum}`);
    }
    return normalized;
  }
  if (definition.type === 'json') {
    try {
      const parsed = JSON.parse(String(value));
      if (definition.shape === 'object'
        && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
        throw new CliUsageError(`--${definition.name} must be a JSON object`);
      }
      return parsed;
    } catch (error) {
      if (error instanceof CliUsageError) throw error;
      throw new CliUsageError(`--${definition.name} must be valid JSON`);
    }
  }
  const normalized = String(value);
  if (definition.choices && !definition.choices.includes(normalized)) {
    throw new CliUsageError(`--${definition.name} must be one of: ${definition.choices.join(', ')}`);
  }
  return normalized;
}

function optionPresent(values, name, explicitNames = null) {
  if (explicitNames && !explicitNames.has(name)) return false;
  const value = values[name];
  return value != null
    && value !== ''
    && (!Array.isArray(value) || value.length > 0);
}

function constraintError(definition, constraint, message, values) {
  const error = new CliUsageError(
    message,
    'CLI_CONSTRAINT_VIOLATION',
    {
      command: definition.name,
      constraint
    }
  );
  error.definition = definition;
  error.cliValues = { ...values };
  throw error;
}

function validateConstraints(definition, values, explicitNames = new Set()) {
  for (const constraint of definition.constraints || []) {
    const present = name => optionPresent(
      values,
      name,
      constraint.explicit ? explicitNames : null
    );
    if (constraint.type === 'exactlyOne') {
      const count = constraint.options.filter(present).length;
      if (count !== 1) {
        constraintError(
          definition,
          constraint,
          `Exactly one of ${constraint.options.map(name => `--${name}`).join(', ')} is required`,
          values
        );
      }
      continue;
    }
    if (constraint.type === 'atMostOne') {
      const selected = constraint.options.filter(present);
      if (selected.length > 1) {
        constraintError(
          definition,
          constraint,
          `Options ${selected.map(name => `--${name}`).join(', ')} cannot be used together`,
          values
        );
      }
      continue;
    }
    if (constraint.type === 'atLeastOne') {
      if (!constraint.options.some(present)) {
        constraintError(
          definition,
          constraint,
          `At least one of ${constraint.options.map(name => `--${name}`).join(', ')} is required`,
          values
        );
      }
      continue;
    }
    if (constraint.type === 'conflicts') {
      const left = constraint.left.filter(present);
      const right = constraint.right.filter(present);
      if (left.length && right.length) {
        constraintError(
          definition,
          constraint,
          `${left.map(name => `--${name}`).join(', ')} cannot be combined with ${right.map(name => `--${name}`).join(', ')}`,
          values
        );
      }
      continue;
    }
    if (constraint.type === 'unlessAnyRequireAny') {
      const bypassed = constraint.unless.some(name => optionPresent(values, name));
      if (!bypassed && !constraint.options.some(name => optionPresent(values, name))) {
        constraintError(
          definition,
          constraint,
          `At least one of ${constraint.options.map(name => `--${name}`).join(', ')} is required unless ${constraint.unless.map(name => `--${name}`).join(' or ')} is used`,
          values
        );
      }
      continue;
    }
    constraintError(
      definition,
      constraint,
      `Unknown registry constraint: ${constraint.type}`,
      values
    );
  }
}

function parseOptions(tokens, definition, { enforceRequirements = true } = {}) {
  const definitions = optionMapFor(definition);
  const values = {};
  const explicitNames = new Set();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith('--')) throw new CliUsageError(`Unexpected argument: ${token}`);
    const name = token.slice(2);
    const optionDefinition = definitions.get(name);
    if (!optionDefinition) throw new CliUsageError(`Unknown option for ${definition.name}: --${name}`);
    if (Object.hasOwn(values, name) && !optionDefinition.repeatable) {
      throw new CliUsageError(`Option --${name} may only be provided once`);
    }
    explicitNames.add(name);

    let rawValue;
    if (optionDefinition.type === 'boolean') {
      const next = tokens[index + 1];
      if (next === 'true' || next === 'false') {
        rawValue = next;
        index += 1;
      } else {
        rawValue = true;
      }
    } else {
      rawValue = tokens[index + 1];
      if (rawValue == null || rawValue.startsWith('--')) {
        throw new CliUsageError(`Missing value for --${name}`);
      }
      index += 1;
    }

    const normalized = normalizeOptionValue(optionDefinition, rawValue);
    if (optionDefinition.repeatable) {
      if (!Object.hasOwn(values, name)) values[name] = [];
      values[name].push(normalized);
    } else {
      values[name] = normalized;
    }
  }

  for (const optionDefinition of definitions.values()) {
    if (!Object.hasOwn(values, optionDefinition.name) && optionDefinition.default !== undefined) {
      values[optionDefinition.name] = optionDefinition.default;
    }
    if (enforceRequirements && optionDefinition.required) {
      const value = values[optionDefinition.name];
      const missing = value == null || value === '' || (Array.isArray(value) && value.length === 0);
      if (missing) throw new CliUsageError(`--${optionDefinition.name} is required for ${definition.name}`);
    }
    if (enforceRequirements && optionDefinition.repeatable && Array.isArray(values[optionDefinition.name])) {
      if (optionDefinition.minimumItems != null
        && values[optionDefinition.name].length < optionDefinition.minimumItems) {
        throw new CliUsageError(
          `--${optionDefinition.name} must be provided at least ${optionDefinition.minimumItems} times`
        );
      }
      if (optionDefinition.maximumItems != null
        && values[optionDefinition.name].length > optionDefinition.maximumItems) {
        throw new CliUsageError(
          `--${optionDefinition.name} may be provided at most ${optionDefinition.maximumItems} times`
        );
      }
    }
  }
  if (enforceRequirements) validateConstraints(definition, values, explicitNames);
  return values;
}

function helpInvocation(resource = null, action = null, optionTokens = []) {
  const definition = COMMAND_MAP.get('help');
  const values = parseOptions(optionTokens, definition);
  if (resource) values.resource = resource;
  if (action) values.action = action;
  return { definition, values };
}

function parseInvocation(argv = []) {
  const tokens = argv.map(String);
  if (!tokens.length) return helpInvocation();
  if (tokens[0] === '--help' || tokens[0] === '-h') {
    return helpInvocation(null, null, tokens.slice(1));
  }
  if (tokens[0] === '--version') {
    const definition = COMMAND_MAP.get('version');
    return { definition, values: parseOptions(tokens.slice(1), definition) };
  }

  if (tokens[0] === 'help') {
    const topicTokens = [];
    let index = 1;
    while (index < tokens.length && !tokens[index].startsWith('--') && topicTokens.length < 2) {
      topicTokens.push(tokens[index]);
      index += 1;
    }
    const rootTopic = topicTokens.length === 1
      && COMMAND_MAP.get(topicTokens[0])?.resource === 'root';
    return helpInvocation(
      rootTopic ? 'root' : (topicTokens[0] || null),
      rootTopic ? topicTokens[0] : (topicTokens[1] || null),
      tokens.slice(index)
    );
  }

  const rootDefinition = COMMAND_MAP.get(tokens[0]);
  if (rootDefinition && rootDefinition.resource === 'root') {
    if (tokens.includes('--help') || tokens.includes('-h')) {
      const helpTokens = tokens.slice(1).filter(token => token !== '--help' && token !== '-h');
      const parsed = parseOptions(helpTokens, rootDefinition, { enforceRequirements: false });
      const values = Object.fromEntries(
        GLOBAL_OPTIONS
          .filter(item => Object.hasOwn(parsed, item.name))
          .map(item => [item.name, parsed[item.name]])
      );
      values.resource = 'root';
      values.action = tokens[0];
      return { definition: COMMAND_MAP.get('help'), values };
    }
    return { definition: rootDefinition, values: parseOptions(tokens.slice(1), rootDefinition) };
  }

  const resource = tokens[0];
  const action = tokens[1];
  if (!action || action === '--help' || action === '-h') {
    return helpInvocation(
      resource,
      null,
      action ? tokens.slice(2) : []
    );
  }
  const definition = COMMAND_MAP.get(`${resource}.${action}`);
  if (!definition) {
    const resources = [...new Set(COMMANDS.filter(item => item.resource !== 'root').map(item => item.resource))];
    if (!resources.includes(resource)) {
      throw new CliUsageError(`Unknown resource: ${resource}`, 'CLI_UNKNOWN_RESOURCE', { resources });
    }
    const actions = COMMANDS.filter(item => item.resource === resource).map(item => item.action);
    throw new CliUsageError(
      `Unknown ${resource} action: ${action}`,
      'CLI_UNKNOWN_ACTION',
      { resource, actions }
    );
  }
  if (tokens.slice(2).includes('--help') || tokens.slice(2).includes('-h')) {
    const helpTokens = tokens.slice(2).filter(token => token !== '--help' && token !== '-h');
    const parsed = parseOptions(helpTokens, definition, { enforceRequirements: false });
    const values = Object.fromEntries(
      GLOBAL_OPTIONS
        .filter(item => Object.hasOwn(parsed, item.name))
        .map(item => [item.name, parsed[item.name]])
    );
    values.resource = resource;
    values.action = action;
    return { definition: COMMAND_MAP.get('help'), values };
  }
  return { definition, values: parseOptions(tokens.slice(2), definition) };
}

function helpDocument(resource = null, action = null) {
  let commands = COMMANDS;
  if (resource && action) {
    const key = resource === 'root' ? action : `${resource}.${action}`;
    const definition = COMMAND_MAP.get(key);
    if (!definition) throw new CliUsageError(`Unknown help topic: ${resource} ${action}`);
    commands = [definition];
  } else if (resource) {
    commands = COMMANDS.filter(item => item.resource === resource || (resource === 'root' && item.resource === 'root'));
    if (!commands.length) throw new CliUsageError(`Unknown help resource: ${resource}`);
  }
  return {
    contract: 'TradingLabCliHelp',
    version: 1,
    usage: 'npm --silent run lab -- <resource> <action> [options]',
    defaults: {
      output: 'versioned JSON',
      database: 'shared Trading Lab database unless --db is supplied',
      network: 'disabled unless a network-capable action receives --allow-network and --yes'
    },
    commands: commands.map(publicCommand)
  };
}

function optionLabel(definition) {
  const value = definition.type === 'boolean' ? '' : ` <${definition.type}>`;
  const required = definition.required ? ' (required)' : '';
  const repeatable = definition.repeatable ? ' (repeatable)' : '';
  const choices = definition.choices ? ` [${definition.choices.join('|')}]` : '';
  return `  --${definition.name}${value}${required}${repeatable}${choices}`;
}

function constraintLabel(constraint) {
  return `  Constraint: ${constraint.description || constraint.type}`;
}

function helpText(document) {
  const lines = [
    'Trading Lab research CLI',
    '',
    `Usage: ${document.usage}`,
    '',
    'Use `manifest` for the complete machine-readable command contract.',
    ''
  ];
  for (const definition of document.commands) {
    const commandName = definition.resource === 'root'
      ? definition.action
      : `${definition.resource} ${definition.action}`;
    lines.push(commandName, `  ${definition.description}`);
    for (const optionDefinition of definition.options) lines.push(optionLabel(optionDefinition));
    for (const constraint of definition.constraints || []) lines.push(constraintLabel(constraint));
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

function successEnvelope({ command, data, effects, appHash = null, metadata = null }) {
  return {
    contract: 'TradingLabCliResponse',
    version: 1,
    ok: true,
    command,
    effects,
    ...(appHash ? { appHash } : {}),
    ...(metadata ? { metadata } : {}),
    data
  };
}

function errorEnvelope({ command = null, error, effects = null }) {
  return {
    contract: 'TradingLabCliError',
    version: 1,
    ok: false,
    ...(command ? { command } : {}),
    ...(effects ? { effects } : {}),
    error: {
      code: error?.apiCode || 'CLI_OPERATION_FAILED',
      message: error?.message || 'Trading Lab command failed',
      ...(error?.details ? { details: error.details } : {})
    }
  };
}

function assertSafety(definition, values) {
  if (definition.effects.persistentMutation && values.yes !== true) {
    throw new CliUsageError(
      `${definition.name} changes persistent research state; rerun with --yes after confirming the action is intended`,
      'CLI_CONFIRMATION_REQUIRED',
      { requiredFlag: '--yes' }
    );
  }
  if (definition.effects.networkAccess === 'possible' && values['allow-network'] !== true) {
    throw new CliUsageError(
      `${definition.name} may contact an external provider; rerun with --allow-network and --yes`,
      'CLI_NETWORK_OPT_IN_REQUIRED',
      { requiredFlags: ['--allow-network', '--yes'] }
    );
  }
}

function manifest() {
  return commandManifest();
}

module.exports = {
  CliUsageError,
  assertSafety,
  errorEnvelope,
  helpDocument,
  helpText,
  manifest,
  normalizeOptionValue,
  parseInvocation,
  parseOptions,
  successEnvelope,
  validateConstraints
};
