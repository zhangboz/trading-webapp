'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  compareSnapshotBars,
  createMarketDataSnapshot,
  decodeMarketDataSnapshot
} = require('./marketDataSnapshot');

function bar(index, overrides = {}) {
  const close = 100 + index;
  return {
    contract: 'MarketBar',
    version: 1,
    symbol: 'TEST',
    timestamp: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    timeframe: '1d',
    open: close - 0.5,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1000 + index,
    source: 'FIXTURE',
    provenance: { provider: 'fixture', nested: { b: 2, a: 1 } },
    ...overrides
  };
}

test('market-data snapshots are canonical, compressed, deterministic, and exactly decodable', () => {
  const firstBars = Array.from({ length: 20 }, (_, index) => bar(index));
  const reordered = firstBars.map(item => ({
    ...item,
    provenance: { nested: { a: 1, b: 2 }, provider: 'fixture' }
  }));
  const first = createMarketDataSnapshot(firstBars, { createdAt: '2026-07-18T00:00:00.000Z' });
  const second = createMarketDataSnapshot(reordered, { createdAt: '2026-07-19T00:00:00.000Z' });
  assert.equal(second.hash, first.hash);
  assert.equal(second.id, first.id);
  assert.equal(second.compressedBars, first.compressedBars);
  assert.ok(first.compressedBytes < first.uncompressedBytes);

  const decoded = decodeMarketDataSnapshot({
    canonical_hash: first.hash,
    symbol: first.symbol,
    timeframe: first.timeframe,
    created_at: first.createdAt,
    storage_encoding: first.storageEncoding,
    compressed_bars_base64: first.compressedBars
  });
  assert.equal(decoded.hash, first.hash);
  assert.deepEqual(decoded.bars, first.bars);
});

test('snapshot verification reports changed, added, and missing bars deterministically', () => {
  const stored = [bar(0), bar(1), bar(2)];
  const current = [bar(0), bar(1, { close: 999 }), bar(3)];
  const comparison = compareSnapshotBars(stored, current, { symbol: 'TEST', timeframe: '1d' });
  assert.equal(comparison.matches, false);
  assert.deepEqual(comparison.counts, { changed: 1, added: 1, missing: 1 });
  assert.equal(comparison.changed[0].timestamp, stored[1].timestamp);
  assert.equal(comparison.missing[0].timestamp, stored[2].timestamp);
  assert.equal(comparison.added[0].timestamp, current[2].timestamp);
});

test('snapshot integrity verification rejects corrupted compressed content', () => {
  const snapshot = createMarketDataSnapshot([bar(0), bar(1)]);
  const corrupted = Buffer.from(snapshot.compressedBars, 'base64');
  corrupted[Math.floor(corrupted.length / 2)] ^= 0xff;
  assert.throws(() => decodeMarketDataSnapshot({
    canonical_hash: snapshot.hash,
    symbol: snapshot.symbol,
    timeframe: snapshot.timeframe,
    created_at: snapshot.createdAt,
    storage_encoding: snapshot.storageEncoding,
    compressed_bars_base64: corrupted.toString('base64')
  }));
});
