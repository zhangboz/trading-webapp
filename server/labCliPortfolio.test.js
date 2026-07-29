'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PORTFOLIO_EXAMPLE_SPEC,
  executePortfolioAction,
  parsePortfolioSpec
} = require('./labCliPortfolio');

function serviceStub(overrides = {}) {
  return {
    runPortfolioBacktest: spec => ({ id: 'pbt_run/1', state: 'completed', spec }),
    listRuns: limit => [{ id: 'pbt_list', limit }],
    getRun: id => ({ id, state: 'completed', report: { runId: id } }),
    reproduceRun: id => ({ id: `${id}_copy`, state: 'completed', reproducedFrom: id }),
    ...overrides
  };
}

test('portfolio lab adapter exposes a deterministic immutable-snapshot example', () => {
  const first = executePortfolioAction({ action: 'example' });
  const second = executePortfolioAction({ action: 'example' });

  assert.deepEqual(first, second);
  assert.equal(first.desiredExitCode, 0);
  assert.equal(first.appHash, '#/portfolio-strategies');
  assert.match(first.data.example.assets[0].snapshotId, /REPLACE_WITH/);
  assert.equal(Object.isFrozen(PORTFOLIO_EXAMPLE_SPEC), true);

  first.data.example.name = 'Caller-owned copy';
  assert.equal(PORTFOLIO_EXAMPLE_SPEC.name, 'Two-asset rotation example');
});

test('portfolio lab adapter parses inline and file specs without process access', () => {
  assert.deepEqual(parsePortfolioSpec({ spec: '{"name":"Inline"}' }), { name: 'Inline' });
  assert.deepEqual(
    parsePortfolioSpec(
      { 'spec-file': 'portfolio.json' },
      { readFile: file => {
        assert.equal(file, 'portfolio.json');
        return '{"name":"File"}';
      } }
    ),
    { name: 'File' }
  );
  assert.throws(
    () => parsePortfolioSpec({ spec: '{}', 'spec-file': 'portfolio.json' }),
    /either --spec or --spec-file/
  );
  assert.throws(() => parsePortfolioSpec({}), /is required/);
});

test('portfolio lab adapter maps run, list, show, report, and reproduce actions', () => {
  const portfolioBacktestService = serviceStub();

  const run = executePortfolioAction({
    action: 'run',
    values: { spec: '{"name":"Run"}' },
    portfolioBacktestService
  });
  assert.equal(run.data.run.spec.name, 'Run');
  assert.equal(run.appHash, '#/portfolio-strategies/pbt_run%2F1');
  assert.equal(run.desiredExitCode, 0);

  const list = executePortfolioAction({
    action: 'list',
    values: { limit: '7' },
    portfolioBacktestService
  });
  assert.equal(list.data.runs[0].limit, '7');
  assert.equal(list.appHash, '#/portfolio-strategies');

  const show = executePortfolioAction({
    action: 'show',
    values: { 'run-id': 'pbt_show' },
    portfolioBacktestService
  });
  assert.equal(show.data.run.id, 'pbt_show');
  assert.equal(show.appHash, '#/portfolio-strategies/pbt_show');

  const report = executePortfolioAction({
    action: 'report',
    values: { 'run-id': 'pbt_report' },
    portfolioBacktestService
  });
  assert.deepEqual(report.data.report, { runId: 'pbt_report' });
  assert.equal(report.appHash, '#/portfolio-strategies/pbt_report');

  const reproduced = executePortfolioAction({
    action: 'reproduce',
    values: { 'run-id': 'pbt_original' },
    portfolioBacktestService
  });
  assert.equal(reproduced.data.run.reproducedFrom, 'pbt_original');
  assert.equal(reproduced.appHash, '#/portfolio-strategies/pbt_original_copy');
});

test('portfolio lab adapter requests exit code 2 for incomplete executions', () => {
  const portfolioBacktestService = serviceStub({
    runPortfolioBacktest: () => ({ id: 'pbt_failed', state: 'failed' }),
    reproduceRun: () => ({ id: 'pbt_queued', state: 'queued' })
  });

  assert.equal(executePortfolioAction({
    action: 'run',
    values: { spec: '{}' },
    portfolioBacktestService
  }).desiredExitCode, 2);

  assert.equal(executePortfolioAction({
    action: 'reproduce',
    values: { 'run-id': 'pbt_original' },
    portfolioBacktestService
  }).desiredExitCode, 2);
});
