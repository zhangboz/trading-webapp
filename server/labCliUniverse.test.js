'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { executeUniverse, universeHash } = require('./labCliUniverse');

const definition = {
  contract: 'ResearchUniverseDefinition',
  version: 1,
  id: 'cross-asset-etf-core-v1',
  hash: 'a'.repeat(64),
  name: 'Cross-asset ETF core',
  description: 'Five category ETF panel',
  provider: { id: 'tiingo-eod', kind: 'real-provider', adjustmentStatus: 'provider-adjusted' },
  timeframe: '1d',
  requestedRange: { startDate: '2010-01-01', endDate: '2026-07-28' },
  members: [
    { symbol: 'SPY', category: 'us-equity' },
    { symbol: 'EFA', category: 'international-equity' }
  ],
  supportSeries: [{ symbol: 'BIL', category: 'cash-proxy' }]
};

const snapshot = {
  contract: 'UniverseSnapshot',
  version: 1,
  id: 'usnap_ready',
  hash: 'b'.repeat(64),
  definition: { id: definition.id, hash: definition.hash, name: definition.name },
  members: [{ symbol: 'SPY' }, { symbol: 'EFA' }],
  supportSeries: [{ symbol: 'BIL' }],
  createdAt: '2026-07-29T00:00:00.000Z'
};

function services(overrides = {}) {
  return {
    universes: {
      listDefinitions: () => [definition],
      listSnapshots: () => [snapshot],
      listAcquisitions: () => [],
      getDefinition: () => definition,
      getSnapshot: () => snapshot,
      createAcquisitionPlan: async () => ({
        contract: 'UniverseAcquisitionPlan',
        version: 1,
        id: 'uap_ready',
        hash: 'c'.repeat(64),
        definition: { id: definition.id, hash: definition.hash, name: definition.name },
        provider: definition.provider,
        requestedRange: definition.requestedRange,
        summary: {
          canAcquire: true,
          projectedUpstreamRequests: 13,
          projectedResponseBytes: 12_000_000,
          blockingReasons: [],
          limits: {
            maximumProjectedUpstreamRequests: 16,
            maximumProjectedResponseBytes: 64 * 1024 * 1024
          }
        }
      }),
      acquire: async (_id, { safetyGate }) => {
        assert.equal(await safetyGate({ persistentMutation: true, networkRequired: true }), true);
        return {
          contract: 'UniverseAcquisition',
          version: 1,
          id: 'uap_ready',
          state: 'completed',
          plan: {
            id: 'uap_ready',
            hash: 'c'.repeat(64),
            definition: { id: definition.id, name: definition.name },
            provider: definition.provider,
            requestedRange: definition.requestedRange,
            summary: { projectedUpstreamRequests: 13 }
          },
          progress: { completed: 3, failed: 0, total: 3 },
          members: [],
          snapshot
        };
      },
      verifySnapshot: () => ({
        contract: 'UniverseSnapshotVerification',
        version: 1,
        snapshotId: snapshot.id,
        definition: snapshot.definition,
        matches: true
      }),
      ...overrides
    }
  };
}

test('universe list returns compact definitions with immutable readiness', async () => {
  const result = await executeUniverse('list', { limit: 20 }, services());
  assert.equal(result.data.contract, 'TradingLabUniverseCatalog');
  assert.equal(result.data.definitions[0].latestSnapshot.id, snapshot.id);
  assert.equal(result.data.definitions[0].categories.length, 2);
});

test('universe plan reports exact hard-limit review and canonical next command', async () => {
  const result = await executeUniverse('plan', {
    'universe-id': definition.id,
    from: '2010-01-01',
    to: '2026-07-28',
    mode: 'cache-first',
    'include-support': true
  }, services());
  assert.equal(result.data.review.canAcquire, true);
  assert.equal(result.data.review.projectedUpstreamRequests, 13);
  assert.match(result.data.review.nextCommand, /--yes --allow-network$/);
});

test('universe acquisition forwards both explicit safety gates', async () => {
  const result = await executeUniverse('acquire', {
    'plan-id': 'uap_ready',
    yes: true,
    'allow-network': true
  }, services());
  assert.equal(result.data.state, 'completed');
  assert.equal(result.desiredExitCode, 0);
  assert.match(result.markdown, /No synthetic fallback/);
});

test('universe deep links preserve definition and snapshot context', () => {
  assert.equal(
    universeHash({ definitionId: definition.id, snapshotId: snapshot.id }),
    '#/datasets?universe=cross-asset-etf-core-v1&universeSnapshot=usnap_ready'
  );
});
