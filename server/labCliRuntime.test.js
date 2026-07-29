'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  assertSharedMutationAvailable,
  effectsFor,
  errorExitCode,
  runCli
} = require('./labCliRuntime');
const { COMMAND_MAP } = require('./labCliRegistry');
const { DEFAULT_DATABASE } = require('./labCliSystem');

test('runtime accepts a package-run separator and emits one v1 JSON envelope', async () => {
  const result = await runCli(['--', 'version']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output.includes('\n'), false);
  assert.deepEqual(JSON.parse(result.output), result.envelope);
  assert.equal(result.envelope.contract, 'TradingLabCliResponse');
  assert.equal(result.envelope.version, 1);
});

test('invalid cross-option input is rejected before the database loader runs', async () => {
  let loaded = false;
  const result = await runCli([
    'strategy',
    'validate',
    '--source',
    'inline',
    '--source-file',
    'source.tsl',
    '--db',
    path.join(__dirname, 'must-not-be-created.db')
  ], {
    loadServer() {
      loaded = true;
      throw new Error('database loader must not run');
    }
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.envelope.error.code, 'CLI_CONSTRAINT_VIOLATION');
  assert.equal(result.envelope.effects.database.opened, false);
  assert.equal(loaded, false);
});

test('shared persistent mutations fail closed while the app server owns the database', async () => {
  const definition = COMMAND_MAP.get('backtest.run');
  await assert.rejects(
    assertSharedMutationAvailable(definition, DEFAULT_DATABASE, {
      serverStatus: async () => ({
        reachable: true,
        host: '127.0.0.1',
        port: 3002
      })
    }),
    error => {
      assert.equal(error.apiCode, 'CLI_SHARED_DATABASE_IN_USE');
      assert.match(error.message, /Stop the server/);
      return true;
    }
  );

  await assert.doesNotReject(assertSharedMutationAvailable(
    definition,
    path.join(__dirname, 'isolated.db'),
    {
      serverStatus: async () => {
        throw new Error('explicit databases should not probe the app server');
      }
    }
  ));
});

test('effects distinguish selected, opened, shared, and temporary databases', () => {
  const selected = effectsFor(
    COMMAND_MAP.get('backtest.run'),
    { yes: true },
    DEFAULT_DATABASE,
    { opened: false }
  );
  assert.equal(selected.database.opened, false);
  assert.equal(selected.database.sharedAppDatabase, true);
  assert.equal(selected.database.visibleAfterServerStart, true);

  const smoke = effectsFor(COMMAND_MAP.get('smoke'), {}, null, { opened: false });
  assert.equal(smoke.database.opened, true);
  assert.equal(smoke.database.temporary, true);
  assert.equal(smoke.database.cleanedUp, true);
});

test('exit code mapper preserves domain result failures', () => {
  assert.equal(errorExitCode({ desiredExitCode: 2 }), 2);
  assert.equal(errorExitCode({ status: 409 }), 2);
  assert.equal(errorExitCode(new Error('invocation failed')), 1);
});
