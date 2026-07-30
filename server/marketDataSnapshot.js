'use strict';

const crypto = require('crypto');
const zlib = require('zlib');

const CONTRACT_VERSION = 1;
const CANONICALIZATION_VERSION = 1;
const STORAGE_ENCODING = 'deflate-raw-base64-v1';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, canonicalValue(value[key])])
    );
  }
  return value;
}

function canonicalBar(bar) {
  if (!bar || typeof bar !== 'object') throw new TypeError('Every market-data snapshot bar must be an object');
  const normalized = {
    contract: 'MarketBar',
    version: 1,
    symbol: String(bar.symbol || ''),
    timestamp: String(bar.timestamp || ''),
    timeframe: String(bar.timeframe || ''),
    open: Number(bar.open),
    high: Number(bar.high),
    low: Number(bar.low),
    close: Number(bar.close),
    volume: Number(bar.volume),
    source: String(bar.source || ''),
    provenance: canonicalValue(bar.provenance || {})
  };
  if (!normalized.symbol || !normalized.timestamp || !normalized.timeframe || !normalized.source) {
    throw new RangeError('Snapshot bars require symbol, timestamp, timeframe, and source');
  }
  for (const field of ['open', 'high', 'low', 'close', 'volume']) {
    if (!Number.isFinite(normalized[field])) throw new RangeError(`Snapshot bar ${field} must be finite`);
  }
  return normalized;
}

function summarizeBars(bars, options = {}) {
  const symbol = bars[0]?.symbol || String(options.symbol || '');
  const timeframe = bars[0]?.timeframe || String(options.timeframe || '');
  if (!symbol || !timeframe) throw new RangeError('A market-data snapshot requires symbol and timeframe');
  let previousTimestamp = '';
  for (const bar of bars) {
    if (bar.symbol !== symbol || bar.timeframe !== timeframe) throw new RangeError('A market-data snapshot cannot mix symbols or timeframes');
    if (bar.timestamp <= previousTimestamp) throw new RangeError('Snapshot bars must have unique ascending timestamps');
    previousTimestamp = bar.timestamp;
  }
  const sources = [...new Set(bars.map(bar => bar.source))].sort();
  const provenance = [];
  const seen = new Set();
  for (const bar of bars) {
    const serialized = JSON.stringify(bar.provenance);
    if (!seen.has(serialized)) {
      seen.add(serialized);
      provenance.push(bar.provenance);
    }
  }
  return {
    symbol,
    timeframe,
    firstTimestamp: bars[0]?.timestamp || null,
    lastTimestamp: bars.at(-1)?.timestamp || null,
    barCount: bars.length,
    sources,
    provenance
  };
}

function createMarketDataSnapshot(rawBars, options = {}) {
  if (!Array.isArray(rawBars)) throw new TypeError('Market-data snapshot bars must be an array');
  const bars = rawBars.map(canonicalBar);
  const summary = summarizeBars(bars, options);
  const canonicalPayload = {
    contract: 'CanonicalMarketDataBars',
    version: CANONICALIZATION_VERSION,
    symbol: summary.symbol,
    timeframe: summary.timeframe,
    bars
  };
  const canonicalJson = JSON.stringify(canonicalPayload);
  const hash = sha256(canonicalJson);
  const compressed = zlib.deflateRawSync(Buffer.from(canonicalJson, 'utf8'), { level: 9 });
  return {
    contract: 'MarketDataSnapshot',
    version: CONTRACT_VERSION,
    id: `mds_${hash.slice(0, 24)}`,
    hash,
    ...summary,
    createdAt: options.createdAt || new Date().toISOString(),
    canonicalizationVersion: CANONICALIZATION_VERSION,
    storageEncoding: STORAGE_ENCODING,
    uncompressedBytes: Buffer.byteLength(canonicalJson, 'utf8'),
    compressedBytes: compressed.byteLength,
    compressedBars: compressed.toString('base64'),
    bars
  };
}

function decodeMarketDataSnapshot(record) {
  const encoding = record.storageEncoding || record.storage_encoding;
  if (encoding !== STORAGE_ENCODING) throw new Error(`Unsupported market-data snapshot encoding ${encoding}`);
  const encoded = record.compressedBars || record.compressed_bars_base64;
  const canonicalJson = zlib.inflateRawSync(Buffer.from(encoded, 'base64')).toString('utf8');
  const expectedHash = record.hash || record.canonical_hash;
  const actualHash = sha256(canonicalJson);
  if (actualHash !== expectedHash) {
    const error = new Error('Stored market-data snapshot failed its SHA-256 integrity check');
    error.code = 'MARKET_DATA_SNAPSHOT_INTEGRITY_FAILED';
    throw error;
  }
  const payload = JSON.parse(canonicalJson);
  if (payload.contract !== 'CanonicalMarketDataBars' || payload.version !== CANONICALIZATION_VERSION || !Array.isArray(payload.bars)) {
    throw new Error('Stored market-data snapshot has an unsupported canonical payload');
  }
  const snapshot = createMarketDataSnapshot(payload.bars, {
    symbol: payload.symbol,
    timeframe: payload.timeframe,
    createdAt: record.createdAt || record.created_at
  });
  if (snapshot.hash !== actualHash) throw new Error('Decoded market-data snapshot is not canonical');
  return snapshot;
}

function barDigest(bar) {
  return sha256(JSON.stringify(canonicalBar(bar)));
}

function compareSnapshotBars(storedBars, currentBars, options = {}) {
  const stored = new Map(storedBars.map(bar => [bar.timestamp, canonicalBar(bar)]));
  const current = new Map(currentBars.map(bar => [bar.timestamp, canonicalBar(bar)]));
  const changed = [];
  const missing = [];
  const added = [];
  for (const [timestamp, before] of stored) {
    const after = current.get(timestamp);
    if (!after) missing.push({ timestamp, storedHash: barDigest(before) });
    else if (JSON.stringify(before) !== JSON.stringify(after)) {
      changed.push({ timestamp, storedHash: barDigest(before), currentHash: barDigest(after) });
    }
  }
  for (const [timestamp, bar] of current) {
    if (!stored.has(timestamp)) added.push({ timestamp, currentHash: barDigest(bar) });
  }
  const currentSnapshot = createMarketDataSnapshot(currentBars, options);
  return {
    contract: 'MarketDataSnapshotVerification',
    version: 1,
    matches: changed.length === 0 && missing.length === 0 && added.length === 0,
    storedBarCount: storedBars.length,
    currentBarCount: currentBars.length,
    currentHash: currentSnapshot.hash,
    counts: { changed: changed.length, added: added.length, missing: missing.length },
    changed,
    added,
    missing
  };
}

module.exports = {
  CANONICALIZATION_VERSION,
  CONTRACT_VERSION,
  STORAGE_ENCODING,
  canonicalBar,
  canonicalValue,
  compareSnapshotBars,
  createMarketDataSnapshot,
  decodeMarketDataSnapshot,
  sha256
};
