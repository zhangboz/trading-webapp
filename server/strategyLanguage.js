'use strict';

const crypto = require('crypto');

const LANGUAGE = 'trading-dsl';
const LANGUAGE_VERSION = 1;
const LIMITS = Object.freeze({
  sourceLength: 16_384,
  sourceLines: 256,
  astNodes: 500,
  astDepth: 32,
  indicators: 32,
  parameters: 24,
  maxWindow: 500,
  workPerBar: 20_000
});

const MARKET_FIELDS = Object.freeze({
  open: 'number',
  high: 'number',
  low: 'number',
  close: 'number',
  volume: 'number',
  bar_index: 'number',
  in_position: 'boolean'
});

const BUILTIN_SIGNATURES = Object.freeze({
  sma: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window - 1' }),
  ema: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window - 1' }),
  rsi: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window - 1' }),
  atr: Object.freeze({ arguments: Object.freeze([{ name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'window - 1' }),
  roc: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window' }),
  pct_return: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window' }),
  rolling_min: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window - 1' }),
  rolling_max: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window - 1' }),
  rolling_mean: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window - 1' }),
  rolling_std: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'window', type: 'bounded_integer' }]), returnType: 'number', lookback: 'series + window - 1' }),
  lag: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'offset', type: 'nonnegative_integer_literal' }]), returnType: 'number', lookback: 'series + offset' }),
  ref: Object.freeze({ arguments: Object.freeze([{ name: 'series', type: 'number' }, { name: 'offset', type: 'nonnegative_integer_literal' }]), returnType: 'number', lookback: 'series + offset' }),
  cross_above: Object.freeze({ arguments: Object.freeze([{ name: 'left', type: 'number' }, { name: 'right', type: 'number' }]), returnType: 'boolean', lookback: 'max(left, right) + 1' }),
  cross_below: Object.freeze({ arguments: Object.freeze([{ name: 'left', type: 'number' }, { name: 'right', type: 'number' }]), returnType: 'boolean', lookback: 'max(left, right) + 1' }),
  percent_equity: Object.freeze({ arguments: Object.freeze([{ name: 'fraction', type: 'number' }]), returnType: 'sizing', lookback: 'argument' }),
  abs: Object.freeze({ arguments: Object.freeze([{ name: 'value', type: 'number' }]), returnType: 'number', lookback: 'argument' })
});

const RISK_RULES = new Set(['stop_loss_pct', 'take_profit_pct', 'max_holding_bars']);

class StrategyCompileError extends Error {
  constructor(message, diagnostics) {
    super(message);
    this.name = 'StrategyCompileError';
    this.status = 400;
    this.apiCode = 'STRATEGY_COMPILE_FAILED';
    this.details = diagnostics;
  }
}

function hashText(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function diagnostic(code, line, column, message, hint) {
  return {
    code,
    severity: 'error',
    line: Math.max(1, Number(line) || 1),
    column: Math.max(1, Number(column) || 1),
    message,
    ...(hint ? { hint } : {})
  };
}

function stripComment(line) {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\' && quoted) {
      escaped = true;
      continue;
    }
    if (character === '"') quoted = !quoted;
    if (character === '#' && !quoted) return line.slice(0, index);
  }
  return line;
}

class ExpressionLexer {
  constructor(text, line, columnOffset) {
    this.text = text;
    this.line = line;
    this.columnOffset = columnOffset;
    this.index = 0;
  }

  token(type, value, start) {
    return { type, value, loc: { line: this.line, column: this.columnOffset + start } };
  }

  next() {
    while (/\s/.test(this.text[this.index] || '')) this.index += 1;
    const start = this.index;
    if (start >= this.text.length) return this.token('eof', '', start);
    const character = this.text[this.index];

    if (/\d|\./.test(character)) {
      const match = this.text.slice(this.index).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
      if (!match) throw diagnostic('DSL_INVALID_NUMBER', this.line, this.columnOffset + start, 'Invalid numeric literal.');
      this.index += match[0].length;
      return this.token('number', Number(match[0]), start);
    }

    if (/[A-Za-z_]/.test(character)) {
      const match = this.text.slice(this.index).match(/^[A-Za-z_][A-Za-z0-9_]*/)[0];
      this.index += match.length;
      return this.token('identifier', match, start);
    }

    const pair = this.text.slice(this.index, this.index + 2);
    if (['>=', '<=', '==', '!='].includes(pair)) {
      this.index += 2;
      return this.token('operator', pair, start);
    }
    if ('+-*/><(),'.includes(character)) {
      this.index += 1;
      return this.token('operator', character, start);
    }
    throw diagnostic(
      'DSL_UNEXPECTED_CHARACTER',
      this.line,
      this.columnOffset + start,
      `Unexpected character "${character}" in expression.`,
      'Only identifiers, numbers, parentheses, commas, and documented operators are allowed.'
    );
  }
}

const PRECEDENCE = { or: 1, and: 2, '==': 3, '!=': 3, '>': 3, '>=': 3, '<': 3, '<=': 3, '+': 4, '-': 4, '*': 5, '/': 5 };

class ExpressionParser {
  constructor(text, line, columnOffset) {
    this.lexer = new ExpressionLexer(text, line, columnOffset);
    this.current = this.lexer.next();
  }

  advance() {
    const previous = this.current;
    this.current = this.lexer.next();
    return previous;
  }

  parse() {
    const expression = this.parseBinary(0);
    if (this.current.type !== 'eof') {
      throw diagnostic('DSL_UNEXPECTED_TOKEN', this.current.loc.line, this.current.loc.column, `Unexpected token "${this.current.value}".`);
    }
    return expression;
  }

  parseBinary(minimumPrecedence) {
    let left = this.parseUnary();
    while (true) {
      const operator = this.current.value;
      const precedence = PRECEDENCE[operator];
      if (precedence == null || precedence < minimumPrecedence) break;
      const token = this.advance();
      const right = this.parseBinary(precedence + 1);
      left = { kind: 'binary', operator, left, right, loc: token.loc };
    }
    return left;
  }

  parseUnary() {
    if (['-', '+', 'not'].includes(this.current.value)) {
      const token = this.advance();
      return { kind: 'unary', operator: token.value, argument: this.parseUnary(), loc: token.loc };
    }
    return this.parsePrimary();
  }

  parsePrimary() {
    const token = this.current;
    if (token.type === 'number') {
      this.advance();
      return { kind: 'literal', valueType: 'number', value: token.value, loc: token.loc };
    }
    if (token.type === 'identifier') {
      this.advance();
      if (token.value === 'true' || token.value === 'false') {
        return { kind: 'literal', valueType: 'boolean', value: token.value === 'true', loc: token.loc };
      }
      if (this.current.value === '(') {
        this.advance();
        const args = [];
        if (this.current.value !== ')') {
          while (true) {
            args.push(this.parseBinary(0));
            if (this.current.value !== ',') break;
            this.advance();
          }
        }
        if (this.current.value !== ')') {
          throw diagnostic('DSL_EXPECTED_TOKEN', this.current.loc.line, this.current.loc.column, 'Expected closing parenthesis.');
        }
        this.advance();
        return { kind: 'call', name: token.value, args, loc: token.loc };
      }
      return { kind: 'identifier', name: token.value, loc: token.loc };
    }
    if (token.value === '(') {
      this.advance();
      const expression = this.parseBinary(0);
      if (this.current.value !== ')') {
        throw diagnostic('DSL_EXPECTED_TOKEN', this.current.loc.line, this.current.loc.column, 'Expected closing parenthesis.');
      }
      this.advance();
      return expression;
    }
    throw diagnostic('DSL_EXPECTED_EXPRESSION', token.loc.line, token.loc.column, 'Expected a number, identifier, function call, or parenthesized expression.');
  }
}

function parseExpression(text, line, columnOffset) {
  return new ExpressionParser(text, line, columnOffset).parse();
}

function parseQuoted(value, line, column, diagnostics) {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    diagnostics.push(diagnostic('DSL_EXPECTED_STRING', line, column, 'Expected a double-quoted string.'));
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed !== 'string') throw new Error('not a string');
    return parsed;
  } catch {
    diagnostics.push(diagnostic('DSL_INVALID_STRING', line, column, 'Invalid double-quoted string or escape sequence.'));
    return null;
  }
}

function literalNumber(node) {
  if (node?.kind === 'literal' && node.valueType === 'number') return node.value;
  if (node?.kind === 'unary' && node.operator === '-' && node.argument.kind === 'literal') return -node.argument.value;
  if (node?.kind === 'unary' && node.operator === '+' && node.argument.kind === 'literal') return node.argument.value;
  return null;
}

function parseParameter(text, line, diagnostics) {
  const match = text.match(/^param\s+([A-Za-z_][A-Za-z0-9_]*)\s+(integer|number|boolean)\s+default\s+(\S+)(?:\s+min\s+(\S+))?(?:\s+max\s+(\S+))?\s*$/);
  if (!match) {
    diagnostics.push(diagnostic('DSL_INVALID_PARAMETER', line, 1, 'Invalid parameter declaration.', 'Use: param name integer|number|boolean default value [min value] [max value].'));
    return null;
  }
  const [, name, type, rawDefault, rawMinimum, rawMaximum] = match;
  let defaultValue;
  let minimum = null;
  let maximum = null;
  if (type === 'boolean') {
    if (!['true', 'false'].includes(rawDefault) || rawMinimum != null || rawMaximum != null) {
      diagnostics.push(diagnostic('DSL_INVALID_PARAMETER_DEFAULT', line, text.indexOf(rawDefault) + 1, 'Boolean parameters require true or false and cannot declare numeric bounds.'));
      return null;
    }
    defaultValue = rawDefault === 'true';
  } else {
    defaultValue = Number(rawDefault);
    minimum = rawMinimum == null ? null : Number(rawMinimum);
    maximum = rawMaximum == null ? null : Number(rawMaximum);
    if (![defaultValue, minimum, maximum].filter(value => value != null).every(Number.isFinite)) {
      diagnostics.push(diagnostic('DSL_INVALID_PARAMETER_DEFAULT', line, text.indexOf(rawDefault) + 1, 'Numeric parameter defaults and bounds must be finite numbers.'));
      return null;
    }
    if (type === 'integer' && ![defaultValue, minimum, maximum].filter(value => value != null).every(Number.isInteger)) {
      diagnostics.push(diagnostic('DSL_INVALID_PARAMETER_DEFAULT', line, text.indexOf(rawDefault) + 1, 'Integer parameter defaults and bounds must be whole numbers.'));
      return null;
    }
    if (minimum != null && maximum != null && minimum > maximum) {
      diagnostics.push(diagnostic('DSL_INVALID_PARAMETER_BOUNDS', line, 1, 'Parameter minimum must not exceed its maximum.'));
    }
    if ((minimum != null && defaultValue < minimum) || (maximum != null && defaultValue > maximum)) {
      diagnostics.push(diagnostic('DSL_PARAMETER_DEFAULT_OUT_OF_RANGE', line, 1, 'Parameter default must be inside its declared bounds.'));
    }
  }
  return { name, type, default: defaultValue, minimum, maximum, loc: { line, column: 1 } };
}

function parseSource(source, diagnostics) {
  const program = {
    contract: 'StrategyProgram',
    version: 1,
    language: LANGUAGE,
    languageVersion: LANGUAGE_VERSION,
    metadata: {},
    market: [],
    parameters: [],
    indicators: [],
    risk: []
  };
  const seen = new Map();
  const lines = source.split(/\r?\n/);

  function unique(key, line) {
    if (seen.has(key)) {
      diagnostics.push(diagnostic('DSL_DUPLICATE_DECLARATION', line, 1, `Duplicate ${key} declaration; first declared on line ${seen.get(key)}.`));
      return false;
    }
    seen.set(key, line);
    return true;
  }

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const raw = stripComment(lines[index]);
    const text = raw.trim();
    if (!text) continue;

    const header = text.match(/^strategy\s+([a-z][a-z0-9-]{0,63})\s+version\s+([1-9]\d*)$/);
    if (header) {
      if (unique('strategy header', lineNumber)) {
        program.id = header[1];
        program.strategyVersion = Number(header[2]);
        program.loc = { line: lineNumber, column: 1 };
      }
      continue;
    }

    const metadata = text.match(/^(name|description|summary)\s+(.+)$/);
    if (metadata) {
      const [, key, value] = metadata;
      if (unique(key, lineNumber)) program.metadata[key] = parseQuoted(value, lineNumber, raw.indexOf(value) + 1, diagnostics);
      continue;
    }

    const market = text.match(/^market\s+(.+)$/);
    if (market) {
      if (unique('market', lineNumber)) {
        program.market = market[1].split(',').map(value => value.trim()).filter(Boolean);
        for (const field of program.market) {
          if (!Object.hasOwn(MARKET_FIELDS, field)) {
            diagnostics.push(diagnostic('DSL_UNKNOWN_MARKET_INPUT', lineNumber, raw.indexOf(field) + 1, `Unknown market input "${field}".`));
          }
        }
      }
      continue;
    }

    if (text.startsWith('param ')) {
      const parameter = parseParameter(text, lineNumber, diagnostics);
      if (parameter) {
        if (program.parameters.some(item => item.name === parameter.name)) {
          diagnostics.push(diagnostic('DSL_DUPLICATE_SYMBOL', lineNumber, 1, `Parameter "${parameter.name}" is already declared.`));
        } else program.parameters.push(parameter);
      }
      continue;
    }

    const indicator = text.match(/^indicator\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (indicator) {
      const [, name, expressionText] = indicator;
      try {
        const column = raw.indexOf(expressionText) + 1;
        program.indicators.push({ name, expression: parseExpression(expressionText, lineNumber, column), loc: { line: lineNumber, column: 1 } });
      } catch (error) {
        diagnostics.push(error.code ? error : diagnostic('DSL_INVALID_EXPRESSION', lineNumber, 1, error.message));
      }
      continue;
    }

    const rule = text.match(/^(entry|exit|size|warmup)\s*=\s*(.+)$/);
    if (rule) {
      const [, key, expressionText] = rule;
      if (!unique(key, lineNumber)) continue;
      try {
        program[key] = parseExpression(expressionText, lineNumber, raw.indexOf(expressionText) + 1);
      } catch (error) {
        diagnostics.push(error.code ? error : diagnostic('DSL_INVALID_EXPRESSION', lineNumber, 1, error.message));
      }
      continue;
    }

    const risk = text.match(/^risk\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (risk) {
      const [, name, expressionText] = risk;
      if (!RISK_RULES.has(name)) {
        diagnostics.push(diagnostic('DSL_UNKNOWN_RISK_RULE', lineNumber, raw.indexOf(name) + 1, `Unknown risk rule "${name}".`, `Allowed rules: ${[...RISK_RULES].join(', ')}.`));
        continue;
      }
      if (program.risk.some(item => item.name === name)) {
        diagnostics.push(diagnostic('DSL_DUPLICATE_SYMBOL', lineNumber, 1, `Risk rule "${name}" is already declared.`));
        continue;
      }
      try {
        program.risk.push({ name, expression: parseExpression(expressionText, lineNumber, raw.indexOf(expressionText) + 1), loc: { line: lineNumber, column: 1 } });
      } catch (error) {
        diagnostics.push(error.code ? error : diagnostic('DSL_INVALID_EXPRESSION', lineNumber, 1, error.message));
      }
      continue;
    }

    const suspicious = /^(import|from|require|fetch|open|class|def|function|const|let|var)\b/.test(text);
    diagnostics.push(diagnostic(
      suspicious ? 'DSL_UNSAFE_GENERAL_CODE' : 'DSL_UNKNOWN_STATEMENT',
      lineNumber,
      1,
      suspicious
        ? 'General-purpose JavaScript, Python, imports, and I/O are not part of the trading DSL.'
        : `Unknown strategy statement: "${text.slice(0, 80)}".`,
      'Use only documented declarative trading DSL statements.'
    ));
  }
  return program;
}

function typeName(parameter) {
  return parameter.type === 'boolean' ? 'boolean' : 'number';
}

function validateWindowArgument(node, parameters, diagnostics, functionName) {
  if (!node) return;
  const literal = literalNumber(node);
  if (literal != null) {
    if (!Number.isInteger(literal) || literal < 1 || literal > LIMITS.maxWindow) {
      diagnostics.push(diagnostic('DSL_INVALID_WINDOW', node.loc.line, node.loc.column, `${functionName} window must be an integer from 1 to ${LIMITS.maxWindow}.`));
    }
    return;
  }
  if (node.kind === 'identifier') {
    const parameter = parameters.get(node.name);
    if (!parameter || parameter.type !== 'integer' || (parameter.minimum ?? 1) < 1 || (parameter.maximum ?? LIMITS.maxWindow) > LIMITS.maxWindow) {
      diagnostics.push(diagnostic('DSL_UNBOUNDED_WINDOW', node.loc.line, node.loc.column, `${functionName} window parameters must be bounded integers from 1 to ${LIMITS.maxWindow}.`));
    }
    return;
  }
  diagnostics.push(diagnostic('DSL_INVALID_WINDOW', node.loc.line, node.loc.column, `${functionName} window must be an integer literal or bounded integer parameter.`));
}

function inferExpression(node, context, diagnostics) {
  if (!node) return 'unknown';
  if (node.kind === 'literal') return node.valueType;
  if (node.kind === 'identifier') {
    if (context.symbols.has(node.name)) return context.symbols.get(node.name);
    if (Object.hasOwn(MARKET_FIELDS, node.name)) {
      if (!context.market.has(node.name)) {
        diagnostics.push(diagnostic('DSL_UNDECLARED_MARKET_INPUT', node.loc.line, node.loc.column, `Market input "${node.name}" is used but not declared.`));
      }
      return MARKET_FIELDS[node.name];
    }
    diagnostics.push(diagnostic('DSL_UNKNOWN_IDENTIFIER', node.loc.line, node.loc.column, `Unknown identifier "${node.name}".`));
    return 'unknown';
  }
  if (node.kind === 'unary') {
    const argument = inferExpression(node.argument, context, diagnostics);
    if (node.operator === 'not') {
      if (argument !== 'boolean' && argument !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, 'Operator not requires a boolean expression.'));
      return 'boolean';
    }
    if (argument !== 'number' && argument !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, `Unary ${node.operator} requires a number.`));
    return 'number';
  }
  if (node.kind === 'binary') {
    const left = inferExpression(node.left, context, diagnostics);
    const right = inferExpression(node.right, context, diagnostics);
    if (['and', 'or'].includes(node.operator)) {
      if (![left, right].every(type => type === 'boolean' || type === 'unknown')) diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, `${node.operator} requires boolean operands.`));
      return 'boolean';
    }
    if (['>', '>=', '<', '<='].includes(node.operator)) {
      if (![left, right].every(type => type === 'number' || type === 'unknown')) diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, `${node.operator} requires numeric operands.`));
      return 'boolean';
    }
    if (['==', '!='].includes(node.operator)) {
      if (left !== 'unknown' && right !== 'unknown' && left !== right) diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, `${node.operator} operands must have the same type.`));
      return 'boolean';
    }
    if (![left, right].every(type => type === 'number' || type === 'unknown')) diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, `${node.operator} requires numeric operands.`));
    return 'number';
  }
  if (node.kind === 'call') {
    const signature = BUILTIN_SIGNATURES[node.name];
    if (!signature) {
      diagnostics.push(diagnostic('DSL_UNKNOWN_FUNCTION', node.loc.line, node.loc.column, `Unknown built-in function "${node.name}".`));
      node.args.forEach(arg => inferExpression(arg, context, diagnostics));
      return 'unknown';
    }
    const expectedCount = signature.arguments.length;
    if (node.args.length !== expectedCount) {
      diagnostics.push(diagnostic('DSL_INVALID_ARGUMENT_COUNT', node.loc.line, node.loc.column, `${node.name} expects ${expectedCount} argument(s), received ${node.args.length}.`));
    }
    const types = node.args.map(arg => inferExpression(arg, context, diagnostics));
    if (node.args.length !== expectedCount) return signature.returnType;
    if (node.name === 'atr') {
      if (types[0] !== 'number' && types[0] !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.args[0].loc.line, node.args[0].loc.column, 'atr window must be numeric.'));
      validateWindowArgument(node.args[0], context.parameters, diagnostics, node.name);
    }
    else if (['sma', 'ema', 'rsi', 'roc', 'pct_return', 'rolling_min', 'rolling_max', 'rolling_mean', 'rolling_std'].includes(node.name)) {
      if (types[0] !== 'number' && types[0] !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.args[0].loc.line, node.args[0].loc.column, `${node.name} first argument must be numeric.`));
      if (types[1] !== 'number' && types[1] !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.args[1].loc.line, node.args[1].loc.column, `${node.name} window must be numeric.`));
      validateWindowArgument(node.args[1], context.parameters, diagnostics, node.name);
    } else if (['lag', 'ref'].includes(node.name)) {
      if (types[0] !== 'number' && types[0] !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.args[0].loc.line, node.args[0].loc.column, `${node.name} first argument must be numeric.`));
      if (types[1] !== 'number' && types[1] !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.args[1].loc.line, node.args[1].loc.column, `${node.name} offset must be numeric.`));
      const offset = literalNumber(node.args[1]);
      if (offset == null || !Number.isInteger(offset) || offset < 0 || offset > LIMITS.maxWindow) {
        diagnostics.push(diagnostic(
          offset != null && offset < 0 ? 'DSL_FUTURE_BAR_ACCESS' : 'DSL_INVALID_LAG_OFFSET',
          node.args[1]?.loc.line || node.loc.line,
          node.args[1]?.loc.column || node.loc.column,
          offset != null && offset < 0
            ? 'Negative lag/ref offsets would access future bars and are forbidden.'
            : `lag/ref offset must be a nonnegative integer literal no greater than ${LIMITS.maxWindow}.`
        ));
      }
    } else if (['cross_above', 'cross_below'].includes(node.name)) {
      if (!types.every(type => type === 'number' || type === 'unknown')) diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, `${node.name} requires numeric arguments.`));
    } else if (['percent_equity', 'abs'].includes(node.name)) {
      if (types[0] !== 'number' && types[0] !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', node.loc.line, node.loc.column, `${node.name} requires a numeric argument.`));
    }
    return signature.returnType;
  }
  return 'unknown';
}

function expressionStats(node) {
  if (!node) return { nodes: 0, depth: 0 };
  const children = node.kind === 'binary'
    ? [node.left, node.right]
    : node.kind === 'unary'
      ? [node.argument]
      : node.kind === 'call' ? node.args : [];
  const childStats = children.map(expressionStats);
  return {
    nodes: 1 + childStats.reduce((sum, item) => sum + item.nodes, 0),
    depth: 1 + Math.max(0, ...childStats.map(item => item.depth))
  };
}

function parameterValue(node, parameters) {
  const literal = literalNumber(node);
  if (literal != null) return literal;
  if (node?.kind === 'identifier' && parameters.has(node.name)) return parameters.get(node.name).default;
  return 1;
}

function lookback(node, parameters) {
  if (!node) return 0;
  if (node.kind === 'binary') return Math.max(lookback(node.left, parameters), lookback(node.right, parameters));
  if (node.kind === 'unary') return lookback(node.argument, parameters);
  if (node.kind !== 'call') return 0;
  const child = Math.max(0, ...node.args.map(arg => lookback(arg, parameters)));
  if (['lag', 'ref'].includes(node.name)) return child + Math.max(0, literalNumber(node.args[1]) || 0);
  if (['cross_above', 'cross_below'].includes(node.name)) return child + 1;
  if (node.name === 'atr') return child + Math.max(0, parameterValue(node.args[0], parameters) - 1);
  if (['sma', 'ema', 'rsi', 'roc', 'pct_return', 'rolling_min', 'rolling_max', 'rolling_mean', 'rolling_std'].includes(node.name)) {
    return child + Math.max(0, parameterValue(node.args[1], parameters) - 1);
  }
  return child;
}

function validateProgram(program, diagnostics) {
  for (const [key, label] of [['id', 'strategy header'], ['strategyVersion', 'strategy header'], ['entry', 'entry'], ['exit', 'exit'], ['size', 'size'], ['warmup', 'warmup']]) {
    if (program[key] == null) diagnostics.push(diagnostic('DSL_MISSING_DECLARATION', 1, 1, `Missing required ${label} declaration.`));
  }
  for (const key of ['name', 'description']) {
    if (!program.metadata[key]) diagnostics.push(diagnostic('DSL_MISSING_DECLARATION', 1, 1, `Missing required ${key} declaration.`));
  }
  if (!program.market.length) diagnostics.push(diagnostic('DSL_MISSING_DECLARATION', 1, 1, 'Missing required market declaration.'));
  if (new Set(program.market).size !== program.market.length) diagnostics.push(diagnostic('DSL_DUPLICATE_MARKET_INPUT', 1, 1, 'Market inputs must not be repeated.'));
  if (program.parameters.length > LIMITS.parameters) diagnostics.push(diagnostic('DSL_PARAMETER_LIMIT', 1, 1, `Strategy has ${program.parameters.length} parameters; maximum is ${LIMITS.parameters}.`));
  if (program.indicators.length > LIMITS.indicators) diagnostics.push(diagnostic('DSL_INDICATOR_LIMIT', 1, 1, `Strategy has ${program.indicators.length} indicators; maximum is ${LIMITS.indicators}.`));

  const parameters = new Map(program.parameters.map(parameter => [parameter.name, parameter]));
  const symbols = new Map(program.parameters.map(parameter => [parameter.name, typeName(parameter)]));
  const context = { parameters, symbols, market: new Set(program.market) };

  for (const indicator of program.indicators) {
    if (symbols.has(indicator.name) || Object.hasOwn(MARKET_FIELDS, indicator.name)) {
      diagnostics.push(diagnostic('DSL_DUPLICATE_SYMBOL', indicator.loc.line, indicator.loc.column, `Indicator "${indicator.name}" conflicts with an existing symbol.`));
      continue;
    }
    const type = inferExpression(indicator.expression, context, diagnostics);
    symbols.set(indicator.name, type);
    indicator.valueType = type;
  }

  const entryType = inferExpression(program.entry, context, diagnostics);
  const exitType = inferExpression(program.exit, context, diagnostics);
  if (entryType !== 'boolean' && entryType !== 'unknown') diagnostics.push(diagnostic('DSL_ENTRY_NOT_BOOLEAN', program.entry.loc.line, program.entry.loc.column, 'Entry expression must produce a boolean.'));
  if (exitType !== 'boolean' && exitType !== 'unknown') diagnostics.push(diagnostic('DSL_EXIT_NOT_BOOLEAN', program.exit.loc.line, program.exit.loc.column, 'Exit expression must produce a boolean.'));
  const isAllCash = program.size?.kind === 'identifier' && program.size.name === 'all_cash';
  const sizeType = isAllCash ? 'sizing' : inferExpression(program.size, context, diagnostics);
  if (!isAllCash && sizeType !== 'sizing' && sizeType !== 'unknown') diagnostics.push(diagnostic('DSL_INVALID_SIZING', program.size.loc.line, program.size.loc.column, 'Size must be all_cash or percent_equity(fraction).'));
  if (isAllCash) program.size = { kind: 'sizing', mode: 'all_cash', loc: program.size.loc };
  else if (program.size?.kind === 'call' && program.size.name === 'percent_equity') {
    program.size = { kind: 'sizing', mode: 'percent_equity', fraction: program.size.args[0], loc: program.size.loc };
  }

  const warmupType = inferExpression(program.warmup, context, diagnostics);
  if (warmupType !== 'number' && warmupType !== 'unknown') diagnostics.push(diagnostic('DSL_INVALID_WARMUP', program.warmup.loc.line, program.warmup.loc.column, 'Warmup must be an integer literal or integer parameter.'));
  if (program.warmup?.kind === 'identifier' && parameters.get(program.warmup.name)?.type !== 'integer') diagnostics.push(diagnostic('DSL_INVALID_WARMUP', program.warmup.loc.line, program.warmup.loc.column, 'Warmup parameter must be typed integer.'));
  const warmupLiteral = literalNumber(program.warmup);
  if (warmupLiteral != null && (!Number.isInteger(warmupLiteral) || warmupLiteral < 0 || warmupLiteral > LIMITS.maxWindow)) diagnostics.push(diagnostic('DSL_INVALID_WARMUP', program.warmup.loc.line, program.warmup.loc.column, `Warmup must be an integer from 0 to ${LIMITS.maxWindow}.`));

  for (const risk of program.risk) {
    const type = inferExpression(risk.expression, context, diagnostics);
    if (type !== 'number' && type !== 'unknown') diagnostics.push(diagnostic('DSL_TYPE_MISMATCH', risk.loc.line, risk.loc.column, `Risk rule ${risk.name} must be numeric.`));
  }

  const expressions = [
    ...program.indicators.map(item => item.expression),
    program.entry,
    program.exit,
    program.size?.fraction,
    program.warmup,
    ...program.risk.map(item => item.expression)
  ].filter(Boolean);
  const stats = expressions.map(expressionStats);
  const totalNodes = stats.reduce((sum, item) => sum + item.nodes, 0);
  const maximumDepth = Math.max(0, ...stats.map(item => item.depth));
  if (totalNodes > LIMITS.astNodes) diagnostics.push(diagnostic('DSL_AST_NODE_LIMIT', 1, 1, `Program has ${totalNodes} expression nodes; maximum is ${LIMITS.astNodes}.`));
  if (maximumDepth > LIMITS.astDepth) diagnostics.push(diagnostic('DSL_AST_DEPTH_LIMIT', 1, 1, `Program expression depth is ${maximumDepth}; maximum is ${LIMITS.astDepth}.`));

  const derivedLookback = Math.max(0, ...expressions.map(expression => lookback(expression, parameters)));
  return { totalNodes, maximumDepth, derivedLookback };
}

function parameterSchema(parameters) {
  const properties = {};
  for (const parameter of parameters) {
    properties[parameter.name] = {
      type: parameter.type === 'integer' ? 'integer' : parameter.type,
      default: parameter.default,
      ...(parameter.minimum != null ? { minimum: parameter.minimum } : {}),
      ...(parameter.maximum != null ? { maximum: parameter.maximum } : {})
    };
  }
  return { type: 'object', additionalProperties: false, properties };
}

function compileStrategy(source) {
  const diagnostics = [];
  if (typeof source !== 'string') {
    diagnostics.push(diagnostic('DSL_SOURCE_TYPE', 1, 1, 'Strategy source must be a string.'));
    return { ok: false, language: LANGUAGE, languageVersion: LANGUAGE_VERSION, diagnostics, compiled: null, sourceHash: null };
  }
  const sourceHash = hashText(source);
  if (source.length > LIMITS.sourceLength) diagnostics.push(diagnostic('DSL_SOURCE_LENGTH_LIMIT', 1, 1, `Source length ${source.length} exceeds the ${LIMITS.sourceLength}-character limit.`));
  const lineCount = source.split(/\r?\n/).length;
  if (lineCount > LIMITS.sourceLines) diagnostics.push(diagnostic('DSL_SOURCE_LINE_LIMIT', 1, 1, `Source has ${lineCount} lines; maximum is ${LIMITS.sourceLines}.`));
  if (diagnostics.length) {
    return { ok: false, language: LANGUAGE, languageVersion: LANGUAGE_VERSION, sourceHash, diagnostics, compiled: null };
  }

  const program = parseSource(source, diagnostics);
  const resources = validateProgram(program, diagnostics);
  const ok = diagnostics.length === 0;
  if (!ok) return { ok, language: LANGUAGE, languageVersion: LANGUAGE_VERSION, sourceHash, diagnostics, compiled: null };

  const canonicalAst = {
    ...program,
    parameterSchema: parameterSchema(program.parameters),
    warmupRequirements: {
      declared: program.warmup,
      derivedLookback: resources.derivedLookback,
      defaultBars: Math.max(
        resources.derivedLookback + 1,
        parameterValue(program.warmup, new Map(program.parameters.map(item => [item.name, item])))
      )
    },
    resourceLimits: LIMITS,
    resourceUsage: resources,
    builtinSetVersion: 1
  };
  const canonicalJson = JSON.stringify(canonicalAst);
  const astHash = hashText(canonicalJson);
  return {
    ok: true,
    language: LANGUAGE,
    languageVersion: LANGUAGE_VERSION,
    sourceHash,
    astHash,
    diagnostics: [],
    compiled: canonicalAst,
    canonicalJson,
    parameterSchema: canonicalAst.parameterSchema
  };
}

function compileOrThrow(source) {
  const result = compileStrategy(source);
  if (!result.ok) throw new StrategyCompileError('Strategy source did not compile', result.diagnostics);
  return result;
}

module.exports = {
  BUILTIN_SIGNATURES,
  LANGUAGE,
  LANGUAGE_VERSION,
  LIMITS,
  MARKET_FIELDS,
  StrategyCompileError,
  compileOrThrow,
  compileStrategy,
  hashText,
  literalNumber,
  parseExpression
};
