'use strict';

const STRATEGIES = {
  'sma-crossover': {
    id: 'sma-crossover',
    version: 1,
    name: 'Simple moving-average crossover',
    defaults: { fastPeriod: 10, slowPeriod: 30 }
  },
  'buy-and-hold': {
    id: 'buy-and-hold',
    version: 1,
    name: 'Buy and hold',
    defaults: {}
  }
};

class BacktestValidationError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = 'BacktestValidationError';
    this.status = 400;
    this.apiCode = 'INVALID_BACKTEST_INPUT';
    this.details = details;
  }
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function numberValue(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) {
    return Number(value);
  }
  return NaN;
}

function validateRunSettings(input) {
  const details = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BacktestValidationError('Backtest input must be a JSON object');
  }
  const symbol = String(input.symbol || '').trim().toUpperCase();
  if (!/^(?=.{1,12}$)[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?$/.test(symbol)) {
    details.push({ field: 'symbol', message: 'must be a valid 1-12 character ticker' });
  }
  const startDate = String(input.startDate || input.from || '');
  const endDate = String(input.endDate || input.to || '');
  if (!validDate(startDate)) details.push({ field: 'startDate', message: 'must use YYYY-MM-DD' });
  if (!validDate(endDate)) details.push({ field: 'endDate', message: 'must use YYYY-MM-DD' });
  if (validDate(startDate) && validDate(endDate) && startDate > endDate) {
    details.push({ field: 'dateRange', message: 'startDate must not be after endDate' });
  }
  const startingCash = numberValue(input.startingCash ?? 10000);
  if (!Number.isFinite(startingCash) || startingCash < 100 || startingCash > 1_000_000_000) {
    details.push({ field: 'startingCash', message: 'must be between 100 and 1000000000' });
  }
  const timeframe = String(input.timeframe || '1d').trim().toLowerCase();
  if (!['1d', '1m'].includes(timeframe)) details.push({ field: 'timeframe', message: 'must be one of: 1d, 1m' });
  const riskFreeRate = numberValue(input.riskFreeRate ?? 0);
  if (!Number.isFinite(riskFreeRate) || riskFreeRate < -0.2 || riskFreeRate > 1) {
    details.push({ field: 'riskFreeRate', message: 'must be between -0.2 and 1 as an annual decimal rate' });
  }
  if (details.length) throw new BacktestValidationError('Backtest input validation failed', details);
  return { symbol, startDate, endDate, startingCash, timeframe, riskFreeRate };
}

function validateBacktestInput(input) {
  const details = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BacktestValidationError('Backtest input must be a JSON object');
  }

  const strategyId = String(input.strategy?.id || input.strategy || '').trim().toLowerCase();
  const definition = STRATEGIES[strategyId];
  if (!definition) details.push({ field: 'strategy', message: `must be one of: ${Object.keys(STRATEGIES).join(', ')}` });

  const requestedVersion = Number(input.strategy?.version ?? input.strategyVersion ?? 1);
  if (!Number.isInteger(requestedVersion) || requestedVersion !== 1) {
    details.push({ field: 'strategy.version', message: 'must be version 1' });
  }

  let settings;
  try {
    settings = validateRunSettings(input);
  } catch (error) {
    details.push(...(error.details || []));
  }

  const rawParameters = input.strategy?.parameters ?? input.parameters ?? {};
  if (!rawParameters || typeof rawParameters !== 'object' || Array.isArray(rawParameters)) {
    details.push({ field: 'parameters', message: 'must be an object' });
  }
  const parameters = { ...(definition?.defaults || {}), ...(rawParameters || {}) };

  if (strategyId === 'sma-crossover') {
    for (const key of ['fastPeriod', 'slowPeriod']) {
      parameters[key] = numberValue(parameters[key]);
      if (!Number.isInteger(parameters[key]) || parameters[key] < 2 || parameters[key] > 500) {
        details.push({ field: `parameters.${key}`, message: 'must be an integer from 2 to 500' });
      }
    }
    if (Number.isInteger(parameters.fastPeriod) && Number.isInteger(parameters.slowPeriod)
      && parameters.fastPeriod >= parameters.slowPeriod) {
      details.push({ field: 'parameters', message: 'fastPeriod must be less than slowPeriod' });
    }
    const unknown = Object.keys(parameters).filter(key => !['fastPeriod', 'slowPeriod'].includes(key));
    if (unknown.length) details.push({ field: 'parameters', message: `unknown parameters: ${unknown.join(', ')}` });
  } else if (definition && Object.keys(parameters).length) {
    details.push({ field: 'parameters', message: 'buy-and-hold does not accept parameters' });
  }

  if (details.length) throw new BacktestValidationError('Backtest input validation failed', details);

  return {
    strategy: {
      id: definition.id,
      version: definition.version,
      name: definition.name,
      parameters
    },
    ...settings
  };
}

module.exports = { BacktestValidationError, STRATEGIES, validateBacktestInput, validateRunSettings };
