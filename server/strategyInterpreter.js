'use strict';

const { LIMITS, literalNumber } = require('./strategyLanguage');

const NOT_COMPUTED = Symbol('not-computed');

class StrategyParameterError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'StrategyParameterError';
    this.status = 400;
    this.apiCode = 'INVALID_STRATEGY_PARAMETERS';
    this.details = details;
  }
}

class StrategyRuntimeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StrategyRuntimeError';
    this.status = 422;
    this.apiCode = code;
  }
}

function normalizeParameters(compiled, overrides = {}) {
  const details = [];
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new StrategyParameterError('Strategy parameters must be an object', [{ field: 'parameters', message: 'must be an object' }]);
  }
  const definitions = new Map(compiled.parameters.map(parameter => [parameter.name, parameter]));
  for (const name of Object.keys(overrides)) {
    if (!definitions.has(name)) details.push({ field: `parameters.${name}`, code: 'UNKNOWN_PARAMETER', message: 'is not declared by this strategy version' });
  }
  const values = {};
  for (const parameter of compiled.parameters) {
    const raw = Object.hasOwn(overrides, parameter.name) ? overrides[parameter.name] : parameter.default;
    let value = raw;
    if (parameter.type === 'boolean') {
      if (raw === 'true') value = true;
      if (raw === 'false') value = false;
      if (typeof value !== 'boolean') details.push({ field: `parameters.${parameter.name}`, code: 'PARAMETER_TYPE', message: 'must be boolean' });
    } else {
      if (typeof raw === 'string' && raw.trim() && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw.trim())) value = Number(raw);
      if (!Number.isFinite(value)) details.push({ field: `parameters.${parameter.name}`, code: 'PARAMETER_TYPE', message: 'must be a finite number' });
      else if (parameter.type === 'integer' && !Number.isInteger(value)) details.push({ field: `parameters.${parameter.name}`, code: 'PARAMETER_TYPE', message: 'must be an integer' });
      else {
        if (parameter.minimum != null && value < parameter.minimum) details.push({ field: `parameters.${parameter.name}`, code: 'PARAMETER_MINIMUM', message: `must be at least ${parameter.minimum}` });
        if (parameter.maximum != null && value > parameter.maximum) details.push({ field: `parameters.${parameter.name}`, code: 'PARAMETER_MAXIMUM', message: `must be at most ${parameter.maximum}` });
      }
    }
    values[parameter.name] = value;
  }
  if (details.length) throw new StrategyParameterError('Strategy parameter validation failed', details);
  return values;
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function runtimeLookback(node, parameters, indicators = new Map(), memo = new Map(), visiting = new Set()) {
  if (!node) return 0;
  if (node.kind === 'identifier' && indicators.has(node.name)) {
    if (memo.has(node.name)) return memo.get(node.name);
    if (visiting.has(node.name)) throw new StrategyRuntimeError('DSL_INVALID_COMPILED_PROGRAM', `Cyclic indicator dependency involving ${node.name}.`);
    visiting.add(node.name);
    const result = runtimeLookback(indicators.get(node.name), parameters, indicators, memo, visiting);
    visiting.delete(node.name);
    memo.set(node.name, result);
    return result;
  }
  if (node.kind === 'binary') return Math.max(
    runtimeLookback(node.left, parameters, indicators, memo, visiting),
    runtimeLookback(node.right, parameters, indicators, memo, visiting)
  );
  if (node.kind === 'unary') return runtimeLookback(node.argument, parameters, indicators, memo, visiting);
  if (node.kind !== 'call') return 0;
  const child = Math.max(0, ...node.args.map(arg => runtimeLookback(arg, parameters, indicators, memo, visiting)));
  const value = argument => {
    const literal = literalNumber(argument);
    if (literal != null) return literal;
    if (argument?.kind === 'identifier' && Object.hasOwn(parameters, argument.name)) return parameters[argument.name];
    return 1;
  };
  if (['lag', 'ref'].includes(node.name)) return child + Math.max(0, value(node.args[1]));
  if (['cross_above', 'cross_below'].includes(node.name)) return child + 1;
  if (node.name === 'atr') return child + Math.max(0, value(node.args[0]) - 1);
  if (['sma', 'ema', 'rsi', 'roc', 'pct_return', 'rolling_min', 'rolling_max', 'rolling_mean', 'rolling_std'].includes(node.name)) {
    return child + Math.max(0, value(node.args[1]) - 1);
  }
  return child;
}

class StrategyInterpreter {
  constructor({ compiled, bars, parameters = {} }) {
    this.compiled = compiled;
    this.bars = bars;
    this.parameters = normalizeParameters(compiled, parameters);
    this.nodeCache = new WeakMap();
    this.indicatorDefinitions = new Map(compiled.indicators.map(item => [item.name, item.expression]));
    this.indicatorSeries = new Map(compiled.indicators.map(item => [item.name, []]));
    this.stateContexts = [];
    this.activeWork = 0;
    const declared = this.resolveInteger(compiled.warmup, 'warmup');
    const expressions = [
      ...compiled.indicators.map(item => item.expression),
      compiled.entry,
      compiled.exit,
      compiled.size?.fraction,
      ...compiled.risk.map(item => item.expression)
    ].filter(Boolean);
    const lookbackMemo = new Map();
    const derived = Math.max(0, ...expressions.map(node => runtimeLookback(node, this.parameters, this.indicatorDefinitions, lookbackMemo)));
    this.warmupBars = Math.max(declared, derived + 1);
  }

  consumeWork() {
    this.activeWork += 1;
    if (this.activeWork > LIMITS.workPerBar) {
      throw new StrategyRuntimeError('DSL_EXECUTION_WORK_LIMIT', `Strategy exceeded ${LIMITS.workPerBar} deterministic evaluation steps on one bar.`);
    }
  }

  cacheFor(node) {
    if (!this.nodeCache.has(node)) this.nodeCache.set(node, []);
    return this.nodeCache.get(node);
  }

  resolveInteger(node, label) {
    const value = node?.kind === 'identifier' ? this.parameters[node.name] : literalNumber(node);
    if (!Number.isInteger(value) || value < 0 || value > LIMITS.maxWindow) {
      throw new StrategyRuntimeError('DSL_INVALID_RUNTIME_WINDOW', `${label} resolved to an invalid window: ${String(value)}.`);
    }
    return value;
  }

  evaluateIndicator(name, index) {
    const series = this.indicatorSeries.get(name);
    if (!series) throw new StrategyRuntimeError('DSL_INVALID_COMPILED_PROGRAM', `Unknown compiled indicator ${name}.`);
    if (series[index] !== undefined) return series[index];
    const expression = this.indicatorDefinitions.get(name);
    const value = this.evaluateNode(expression, index);
    series[index] = value;
    return value;
  }

  evaluateNode(node, index) {
    if (index < 0 || index >= this.bars.length) return null;
    const cache = this.cacheFor(node);
    if (cache[index] !== undefined) return cache[index] === NOT_COMPUTED ? null : cache[index];
    this.consumeWork();
    cache[index] = NOT_COMPUTED;
    let value;

    if (node.kind === 'literal') value = node.value;
    else if (node.kind === 'identifier') {
      if (Object.hasOwn(this.parameters, node.name)) value = this.parameters[node.name];
      else if (this.indicatorDefinitions.has(node.name)) value = this.evaluateIndicator(node.name, index);
      else if (node.name === 'bar_index') value = index;
      else if (node.name === 'in_position') value = Boolean(this.stateContexts[index]?.inPosition);
      else value = this.bars[index]?.[node.name] ?? null;
    } else if (node.kind === 'unary') {
      const argument = this.evaluateNode(node.argument, index);
      if (node.operator === 'not') value = !Boolean(argument);
      else if (argument == null) value = null;
      else value = node.operator === '-' ? -argument : +argument;
    } else if (node.kind === 'binary') {
      const left = this.evaluateNode(node.left, index);
      if (node.operator === 'and' && !Boolean(left)) value = false;
      else if (node.operator === 'or' && Boolean(left)) value = true;
      else {
        const right = this.evaluateNode(node.right, index);
        if (node.operator === 'and') value = Boolean(left) && Boolean(right);
        else if (node.operator === 'or') value = Boolean(left) || Boolean(right);
        else if (left == null || right == null) value = ['>', '>=', '<', '<=', '==', '!='].includes(node.operator) ? false : null;
        else if (node.operator === '+') value = finiteOrNull(left + right);
        else if (node.operator === '-') value = finiteOrNull(left - right);
        else if (node.operator === '*') value = finiteOrNull(left * right);
        else if (node.operator === '/') value = right === 0 ? null : finiteOrNull(left / right);
        else if (node.operator === '>') value = left > right;
        else if (node.operator === '>=') value = left >= right;
        else if (node.operator === '<') value = left < right;
        else if (node.operator === '<=') value = left <= right;
        else if (node.operator === '==') value = left === right;
        else if (node.operator === '!=') value = left !== right;
      }
    } else if (node.kind === 'call') value = this.evaluateCall(node, index);
    else throw new StrategyRuntimeError('DSL_INVALID_COMPILED_PROGRAM', `Unsupported AST node kind ${String(node.kind)}.`);

    cache[index] = value;
    return value;
  }

  windowValues(expression, index, period) {
    if (!Number.isInteger(period) || period < 1 || period > LIMITS.maxWindow) {
      throw new StrategyRuntimeError('DSL_INVALID_RUNTIME_WINDOW', `Indicator window resolved to ${String(period)}.`);
    }
    if (index + 1 < period) return null;
    const values = [];
    for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
      const value = this.evaluateNode(expression, cursor);
      if (!Number.isFinite(value)) return null;
      values.push(value);
    }
    return values;
  }

  evaluateCall(node, index) {
    const arg = position => this.evaluateNode(node.args[position], index);
    if (['lag', 'ref'].includes(node.name)) {
      const offset = literalNumber(node.args[1]);
      if (!Number.isInteger(offset) || offset < 0) throw new StrategyRuntimeError('DSL_FUTURE_BAR_ACCESS', 'Compiled lag/ref offset is unsafe.');
      return this.evaluateNode(node.args[0], index - offset);
    }
    if (['rolling_min', 'rolling_max', 'rolling_mean', 'rolling_std', 'sma'].includes(node.name)) {
      const values = this.windowValues(node.args[0], index, arg(1));
      if (!values) return null;
      if (node.name === 'rolling_min') return Math.min(...values);
      if (node.name === 'rolling_max') return Math.max(...values);
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      if (node.name === 'rolling_std') return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
      return mean;
    }
    if (node.name === 'ema') {
      const period = arg(1);
      if (!Number.isInteger(period) || period < 1 || period > LIMITS.maxWindow) throw new StrategyRuntimeError('DSL_INVALID_RUNTIME_WINDOW', `EMA period resolved to ${String(period)}.`);
      if (index + 1 < period) return null;
      if (index + 1 === period) {
        const seed = this.windowValues(node.args[0], index, period);
        return seed ? seed.reduce((sum, value) => sum + value, 0) / period : null;
      }
      const previous = this.evaluateNode(node, index - 1);
      const current = this.evaluateNode(node.args[0], index);
      return previous == null || current == null ? null : current * (2 / (period + 1)) + previous * (1 - 2 / (period + 1));
    }
    if (node.name === 'rsi') {
      const period = arg(1);
      if (!Number.isInteger(period) || period < 1 || period > LIMITS.maxWindow) throw new StrategyRuntimeError('DSL_INVALID_RUNTIME_WINDOW', `RSI period resolved to ${String(period)}.`);
      if (index < period) return null;
      let gains = 0;
      let losses = 0;
      for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
        const current = this.evaluateNode(node.args[0], cursor);
        const previous = this.evaluateNode(node.args[0], cursor - 1);
        if (!Number.isFinite(current) || !Number.isFinite(previous)) return null;
        const delta = current - previous;
        if (delta > 0) gains += delta;
        else losses -= delta;
      }
      if (losses === 0) return gains === 0 ? 50 : 100;
      const strength = (gains / period) / (losses / period);
      return 100 - 100 / (1 + strength);
    }
    if (node.name === 'atr') {
      const period = arg(0);
      if (!Number.isInteger(period) || period < 1 || period > LIMITS.maxWindow) throw new StrategyRuntimeError('DSL_INVALID_RUNTIME_WINDOW', `ATR period resolved to ${String(period)}.`);
      if (index + 1 < period) return null;
      let sum = 0;
      for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
        const bar = this.bars[cursor];
        const previousClose = cursor > 0 ? this.bars[cursor - 1].close : bar.close;
        sum += Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
      }
      return sum / period;
    }
    if (['roc', 'pct_return'].includes(node.name)) {
      const period = arg(1);
      if (!Number.isInteger(period) || period < 1 || period > LIMITS.maxWindow) throw new StrategyRuntimeError('DSL_INVALID_RUNTIME_WINDOW', `${node.name} period resolved to ${String(period)}.`);
      const current = this.evaluateNode(node.args[0], index);
      const previous = this.evaluateNode(node.args[0], index - period);
      return current == null || previous == null || previous === 0 ? null : current / previous - 1;
    }
    if (['cross_above', 'cross_below'].includes(node.name)) {
      if (index === 0) return false;
      const left = this.evaluateNode(node.args[0], index);
      const right = this.evaluateNode(node.args[1], index);
      const previousLeft = this.evaluateNode(node.args[0], index - 1);
      const previousRight = this.evaluateNode(node.args[1], index - 1);
      if (![left, right, previousLeft, previousRight].every(Number.isFinite)) return false;
      return node.name === 'cross_above'
        ? left > right && previousLeft <= previousRight
        : left < right && previousLeft >= previousRight;
    }
    if (node.name === 'abs') {
      const value = arg(0);
      return value == null ? null : Math.abs(value);
    }
    throw new StrategyRuntimeError('DSL_INVALID_COMPILED_PROGRAM', `Unsupported compiled built-in ${node.name}.`);
  }

  evaluate(index, state) {
    this.activeWork = 0;
    this.stateContexts[index] = { ...state };
    const indicatorValues = {};
    for (const indicator of this.compiled.indicators) indicatorValues[indicator.name] = this.evaluateIndicator(indicator.name, index);
    if (index + 1 < this.warmupBars) {
      return { entry: false, exit: false, sizeFraction: 0, riskReason: null, indicatorValues, warmupBars: this.warmupBars };
    }

    const entry = Boolean(this.evaluateNode(this.compiled.entry, index));
    let exit = Boolean(this.evaluateNode(this.compiled.exit, index));
    let riskReason = null;
    if (state.inPosition) {
      for (const rule of this.compiled.risk) {
        const value = this.evaluateNode(rule.expression, index);
        if (!Number.isFinite(value)) throw new StrategyRuntimeError('DSL_INVALID_RISK_VALUE', `${rule.name} produced a non-finite value.`);
        if (rule.name === 'stop_loss_pct' && (value <= 0 || value > 1)) throw new StrategyRuntimeError('DSL_INVALID_RISK_VALUE', 'stop_loss_pct must resolve within (0, 1].');
        if (rule.name === 'take_profit_pct' && (value <= 0 || value > 10)) throw new StrategyRuntimeError('DSL_INVALID_RISK_VALUE', 'take_profit_pct must resolve within (0, 10].');
        if (rule.name === 'max_holding_bars' && (!Number.isInteger(value) || value < 1 || value > LIMITS.maxWindow)) throw new StrategyRuntimeError('DSL_INVALID_RISK_VALUE', `max_holding_bars must resolve to an integer from 1 to ${LIMITS.maxWindow}.`);
        if (rule.name === 'stop_loss_pct' && this.bars[index].close <= state.entryPrice * (1 - value)) riskReason = 'stop_loss_pct';
        if (rule.name === 'take_profit_pct' && this.bars[index].close >= state.entryPrice * (1 + value)) riskReason = 'take_profit_pct';
        if (rule.name === 'max_holding_bars' && state.holdingBars >= value) riskReason = 'max_holding_bars';
        if (riskReason) {
          exit = true;
          break;
        }
      }
    }

    let sizeFraction = 1;
    if (this.compiled.size.mode === 'percent_equity') {
      sizeFraction = this.evaluateNode(this.compiled.size.fraction, index);
      if (!Number.isFinite(sizeFraction) || sizeFraction <= 0 || sizeFraction > 1) {
        throw new StrategyRuntimeError('DSL_INVALID_POSITION_SIZE', 'percent_equity must resolve within (0, 1].');
      }
    }
    return { entry, exit, sizeFraction, riskReason, indicatorValues, warmupBars: this.warmupBars };
  }
}

module.exports = {
  StrategyInterpreter,
  StrategyParameterError,
  StrategyRuntimeError,
  normalizeParameters,
  runtimeLookback
};
