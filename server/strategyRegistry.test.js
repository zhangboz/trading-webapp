'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EXAMPLES } = require('./strategyExamples');
const { capabilityManifest, compileOrThrow, resolve } = require('./strategyRegistry');

test('language registry dispatches frozen Trading DSL v1 and rejects unknown versions', () => {
  const result = compileOrThrow(EXAMPLES[0].source, { language: 'trading-dsl', languageVersion: 1 });
  assert.equal(result.astHash, '6fe06b0841e6f0f99f4cb63a355ea28c75a01e6bf3f130e866641c1617c3db60');
  assert.equal(resolve('trading-dsl', 1).builtinSetVersion, 1);
  assert.throws(
    () => resolve('trading-dsl', 2),
    error => error.apiCode === 'UNSUPPORTED_STRATEGY_LANGUAGE_VERSION'
      && error.details.supported.includes('trading-dsl@1')
  );
});

test('capability manifest is deterministic and describes every v1 built-in', () => {
  const first = capabilityManifest();
  const second = capabilityManifest();
  assert.deepEqual(second, first);
  assert.equal(first.contract, 'TradingDslCapabilityManifest');
  assert.equal(first.languageVersion, 1);
  assert.equal(first.builtins.length, 16);
  assert.equal(first.builtins.every(item => item.arguments.length > 0 && item.returnType && item.lookback), true);
  assert.deepEqual(first.executionSemantics.actions, ['enter-long', 'exit-long']);
  assert.ok(first.unsupported.includes('future-bar-access'));
});
