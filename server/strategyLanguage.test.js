'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EXAMPLES } = require('./strategyExamples');
const { BUILTIN_SIGNATURES, LIMITS, compileStrategy } = require('./strategyLanguage');

const EXPECTED_EXAMPLE_HASHES = Object.freeze({
  'sma-crossover': {
    source: '8fb18aa8fa4b5050745d0bd47e0d13438873fe24f6e699e83e705f95832e33ce',
    ast: '6fe06b0841e6f0f99f4cb63a355ea28c75a01e6bf3f130e866641c1617c3db60'
  },
  'rsi-mean-reversion': {
    source: 'da3be8780803bd643b63002798167fa9432e3b22111830a91234b2920817112d',
    ast: '724885600ca89b628bb0069ecb4acbece2bf9468219d93a8340ecfb8601ee2bb'
  },
  'price-channel-breakout': {
    source: '3be47dbf53c9dcbace6c6aaa2585292a99c0d059465c3452d9ef50c971b76d61',
    ast: '8afca350a660955fcc96201ac8038bb1be0c96b1e451a540ea7c18a8f4813beb'
  },
  'buy-and-hold': {
    source: 'bd1dd1dde54ad7a3ff8f6ef1287f29a03d7b489c4a34863e8c5f92233b715041',
    ast: 'c189321fd679b38302652a03d23003bb2fff137d6bcc5e62c0b75b3a9d02d58c'
  }
});

function baseSource(replacement = '') {
  return `strategy test-strategy version 1
name "Test strategy"
description "Compiler fixture."
market open, high, low, close, volume, bar_index
${replacement || 'indicator baseline = sma(close, 3)'}
entry = close > baseline
exit = close < baseline
size = all_cash
warmup = 3`;
}

test('all editable example strategies compile into deterministic canonical ASTs and hashes', () => {
  for (const example of EXAMPLES) {
    const first = compileStrategy(example.source);
    const second = compileStrategy(example.source);
    assert.equal(first.ok, true, `${example.id}: ${JSON.stringify(first.diagnostics)}`);
    assert.equal(first.language, 'trading-dsl');
    assert.equal(first.languageVersion, 1);
    assert.equal(first.sourceHash, second.sourceHash);
    assert.equal(first.astHash, second.astHash);
    assert.equal(first.sourceHash, EXPECTED_EXAMPLE_HASHES[example.id].source);
    assert.equal(first.astHash, EXPECTED_EXAMPLE_HASHES[example.id].ast);
    assert.equal(first.canonicalJson, second.canonicalJson);
    assert.equal(first.compiled.id, example.id);
    assert.equal(first.compiled.contract, 'StrategyProgram');
  }
});

test('every built-in rejects missing and excessive arguments with stable located diagnostics', () => {
  for (const [name, signature] of Object.entries(BUILTIN_SIGNATURES)) {
    const calls = [
      `${name}()`,
      `${name}(${Array.from({ length: signature.arguments.length + 1 }, () => 'close').join(', ')})`
    ];
    for (const call of calls) {
      let result;
      assert.doesNotThrow(() => { result = compileStrategy(baseSource(`indicator baseline = ${call}`)); }, call);
      assert.equal(result.ok, false, call);
      const item = result.diagnostics.find(entry => entry.code === 'DSL_INVALID_ARGUMENT_COUNT');
      assert.ok(item, `${call}: ${JSON.stringify(result.diagnostics)}`);
      assert.equal(item.line, 5);
      assert.ok(item.column > 1);
    }
  }
});

test('every built-in handles incorrectly typed and unsafe arguments without throwing', () => {
  const typedCalls = {
    atr: 'atr(true)',
    lag: 'lag(true, true)',
    ref: 'ref(true, true)',
    cross_above: 'cross_above(true, false)',
    cross_below: 'cross_below(true, false)',
    percent_equity: 'percent_equity(true)',
    abs: 'abs(true)'
  };
  for (const name of Object.keys(BUILTIN_SIGNATURES)) {
    const call = typedCalls[name] || `${name}(true, true)`;
    let result;
    assert.doesNotThrow(() => { result = compileStrategy(baseSource(`indicator baseline = ${call}`)); }, call);
    assert.equal(result.ok, false, call);
    assert.equal(result.diagnostics.some(entry => ['DSL_TYPE_MISMATCH', 'DSL_INVALID_WINDOW', 'DSL_UNBOUNDED_WINDOW', 'DSL_INVALID_LAG_OFFSET'].includes(entry.code)), true, call);
    assert.equal(result.diagnostics.every(entry => entry.line >= 1 && entry.column >= 1), true, call);
  }
});

test('v1 built-ins and typed expressions compile through the fixed registry', () => {
  const source = `strategy builtins version 1
name "Built-in coverage"
description "Exercises the restricted numeric and trading functions."
market open, high, low, close, volume, bar_index, in_position
param period integer default 5 min 2 max 20
indicator a = sma(close, period)
indicator b = ema(close, period)
indicator c = rsi(close, period)
indicator d = atr(period)
indicator e = roc(close, period)
indicator f = pct_return(close, period)
indicator g = rolling_min(low, period)
indicator h = rolling_max(high, period)
indicator i = rolling_mean(volume, period)
indicator j = rolling_std(close, period)
indicator k = ref(close, 0)
indicator l = lag(close, 1)
entry = cross_above(a, b) or (c < 30 and abs(e) > 0.01)
exit = cross_below(a, b) or close < g
size = percent_equity(0.5)
risk stop_loss_pct = 0.1
risk take_profit_pct = 0.2
risk max_holding_bars = period
warmup = period`;
  const result = compileStrategy(source);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.compiled.indicators.length, 12);
  assert.deepEqual(result.parameterSchema.properties.period, {
    type: 'integer', default: 5, minimum: 2, maximum: 20
  });
});

test('general-purpose code and unsafe capabilities are rejected with stable located diagnostics', () => {
  const cases = [
    ['import os', 'DSL_UNSAFE_GENERAL_CODE'],
    ['const x = 1', 'DSL_UNSAFE_GENERAL_CODE'],
    ['indicator baseline = fetch(close)', 'DSL_UNKNOWN_FUNCTION'],
    ['indicator baseline = read_file(close)', 'DSL_UNKNOWN_FUNCTION'],
    ['indicator baseline = require(close)', 'DSL_UNKNOWN_FUNCTION'],
    ['indicator baseline = process_env(close)', 'DSL_UNKNOWN_FUNCTION'],
    ['indicator baseline = random(close)', 'DSL_UNKNOWN_FUNCTION']
  ];
  for (const [line, code] of cases) {
    const result = compileStrategy(baseSource(line));
    assert.equal(result.ok, false, line);
    const item = result.diagnostics.find(entry => entry.code === code);
    assert.ok(item, `${line}: ${JSON.stringify(result.diagnostics)}`);
    assert.ok(item.line >= 1);
    assert.ok(item.column >= 1);
    assert.equal(typeof item.message, 'string');
  }
});

test('future references, unknown symbols, unknown functions, and invalid types fail compilation', () => {
  const future = compileStrategy(baseSource('indicator baseline = lag(close, -1)'));
  assert.equal(future.diagnostics.some(item => item.code === 'DSL_FUTURE_BAR_ACCESS'), true);

  const unknown = compileStrategy(baseSource('indicator baseline = mystery(close)'));
  assert.equal(unknown.diagnostics.some(item => item.code === 'DSL_UNKNOWN_FUNCTION'), true);

  const symbol = compileStrategy(baseSource('indicator baseline = missing_value + 1'));
  assert.equal(symbol.diagnostics.some(item => item.code === 'DSL_UNKNOWN_IDENTIFIER'), true);

  const wrongType = compileStrategy(baseSource().replace('entry = close > baseline', 'entry = close + baseline'));
  assert.equal(wrongType.diagnostics.some(item => item.code === 'DSL_ENTRY_NOT_BOOLEAN'), true);
});

test('source, parameter, indicator, AST node, and depth limits reject excessive programs safely', () => {
  const tooLong = compileStrategy('x'.repeat(LIMITS.sourceLength + 1));
  assert.equal(tooLong.diagnostics[0].code, 'DSL_SOURCE_LENGTH_LIMIT');

  const params = Array.from({ length: LIMITS.parameters + 1 }, (_, index) => `param p${index} integer default 2 min 1 max 10`).join('\n');
  const parameterLimit = compileStrategy(baseSource().replace('indicator baseline', `${params}\nindicator baseline`));
  assert.equal(parameterLimit.diagnostics.some(item => item.code === 'DSL_PARAMETER_LIMIT'), true);

  const indicators = Array.from({ length: LIMITS.indicators + 1 }, (_, index) => `indicator i${index} = close + ${index}`).join('\n');
  const indicatorLimit = compileStrategy(baseSource(indicators).replace('entry = close > baseline', 'entry = close > i0').replace('exit = close < baseline', 'exit = close < i0'));
  assert.equal(indicatorLimit.diagnostics.some(item => item.code === 'DSL_INDICATOR_LIMIT'), true);

  const wideExpression = Array.from({ length: 18 }, (_, index) => String(index + 1)).join(' + ');
  const wideIndicators = Array.from({ length: 30 }, (_, index) => `indicator w${index} = close + ${wideExpression}`).join('\n');
  const nodeLimit = compileStrategy(baseSource(wideIndicators).replace('entry = close > baseline', 'entry = close > w0').replace('exit = close < baseline', 'exit = close < w0'));
  assert.equal(nodeLimit.diagnostics.some(item => item.code === 'DSL_AST_NODE_LIMIT'), true);

  const nested = `${'-('.repeat(LIMITS.astDepth + 2)}close${')'.repeat(LIMITS.astDepth + 2)}`;
  const depth = compileStrategy(baseSource(`indicator baseline = ${nested}`));
  assert.equal(depth.ok, false);
  assert.equal(depth.diagnostics.some(item => item.code === 'DSL_AST_DEPTH_LIMIT'), true);
});

test('diagnostics identify exact source line and column for an invalid lag', () => {
  const result = compileStrategy(baseSource('indicator baseline = lag(close, -2)'));
  const item = result.diagnostics.find(entry => entry.code === 'DSL_FUTURE_BAR_ACCESS');
  assert.equal(item.line, 5);
  assert.ok(item.column > 20);
});
