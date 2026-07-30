'use strict';

const v1Language = require('./strategyLanguage');
const { StrategyInterpreter: V1StrategyInterpreter } = require('./strategyInterpreter');
const { EXAMPLES } = require('./strategyExamples');

const DEFAULT_LANGUAGE = 'trading-dsl';
const DEFAULT_LANGUAGE_VERSION = 1;
const registry = new Map([
  [`${DEFAULT_LANGUAGE}@${DEFAULT_LANGUAGE_VERSION}`, Object.freeze({
    language: DEFAULT_LANGUAGE,
    languageVersion: DEFAULT_LANGUAGE_VERSION,
    builtinSetVersion: 1,
    compileStrategy: v1Language.compileStrategy,
    compileOrThrow: v1Language.compileOrThrow,
    Interpreter: V1StrategyInterpreter
  })]
]);

function key(language, languageVersion) {
  return `${language}@${Number(languageVersion)}`;
}

function unsupported(language, languageVersion) {
  const error = new Error(`Unsupported strategy language ${language} version ${languageVersion}.`);
  error.name = 'UnsupportedStrategyLanguageError';
  error.status = 400;
  error.apiCode = 'UNSUPPORTED_STRATEGY_LANGUAGE_VERSION';
  error.details = { language, languageVersion: Number(languageVersion), supported: [...registry.keys()] };
  return error;
}

function resolve(language = DEFAULT_LANGUAGE, languageVersion = DEFAULT_LANGUAGE_VERSION) {
  const implementation = registry.get(key(language, languageVersion));
  if (!implementation) throw unsupported(language, languageVersion);
  return implementation;
}

function compileStrategy(source, options = {}) {
  return resolve(options.language, options.languageVersion).compileStrategy(source);
}

function compileOrThrow(source, options = {}) {
  return resolve(options.language, options.languageVersion).compileOrThrow(source);
}

function createInterpreter({ compiled, ...options }) {
  const implementation = resolve(compiled?.language, compiled?.languageVersion);
  return new implementation.Interpreter({ compiled, ...options });
}

function capabilityManifest() {
  return {
    contract: 'TradingDslCapabilityManifest',
    version: 1,
    language: DEFAULT_LANGUAGE,
    languageVersion: DEFAULT_LANGUAGE_VERSION,
    builtinSetVersion: 1,
    declarations: ['strategy', 'name', 'description', 'summary', 'market', 'param', 'indicator', 'entry', 'exit', 'size', 'risk', 'warmup'],
    builtins: Object.entries(v1Language.BUILTIN_SIGNATURES).map(([name, definition]) => ({ name, ...definition })),
    resourceLimits: v1Language.LIMITS,
    marketFields: Object.entries(v1Language.MARKET_FIELDS).map(([name, type]) => ({ name, type })),
    executionSemantics: {
      signalData: 'completed-bars-only',
      earliestFill: 'next-bar-open',
      positions: 'whole-share-long-only-single-asset',
      actions: ['enter-long', 'exit-long']
    },
    adjacentPortfolioResearch: {
      api: '/api/portfolio-backtests',
      strategyTypes: ['scheduled-target-weights'],
      note: 'Multi-asset allocation is implemented by a separate portfolio adapter, not inside Trading DSL v1.'
    },
    exampleStrategyIds: EXAMPLES.map(example => example.id),
    unsupported: ['arbitrary-code', 'future-bar-access', 'shorts', 'leverage', 'options', 'multi-asset-portfolios-in-trading-dsl-v1', 'live-orders', 'network-io', 'filesystem-io', 'randomness']
  };
}

module.exports = {
  DEFAULT_LANGUAGE,
  DEFAULT_LANGUAGE_VERSION,
  capabilityManifest,
  compileOrThrow,
  compileStrategy,
  createInterpreter,
  resolve
};
