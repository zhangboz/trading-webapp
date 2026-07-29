const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const fetch = require('node-fetch');
const { CATALOG_ALIAS, createNativeDatabase } = require('./nativeDatabase');

const {
  calculateFees,
  shouldTriggerOrder,
  validateOrderInput
} = require('./domain');
const {
  DEMO_DATA_VERSION,
  DEMO_STOCKS,
  generateDemoCandles
} = require('./demoMarket');
const { applyBacktestSchema } = require('./backtestSchema');
const { createBacktestService, ServiceError } = require('./backtestService');
const { createPortfolioBacktestService } = require('./portfolioBacktestService');
const { createExperimentService } = require('./experimentService');
const { compactLegacyExperimentEvidence } = require('./experimentEvidenceCompaction');
const { capabilityManifest } = require('./strategyRegistry');
const { MarketDataProviderRegistry } = require('./marketDataProvider');
const { createCsvMarketDataProvider } = require('./csvMarketDataProvider');
const { createDemoMarketDataProvider } = require('./demoMarketDataProvider');
const { createTiingoMarketDataProvider } = require('./tiingoMarketDataProvider');
const { createTiingoCacheService } = require('./tiingoCacheService');
const { applyTiingoCacheSchema } = require('./tiingoCacheSchema');
const { createMarketDatasetService } = require('./marketDatasetService');
const { applyResearchUniverseSchema } = require('./researchUniverseSchema');
const { createResearchUniverseService } = require('./researchUniverseService');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const app = express();
const PORT = normalizePort(process.env.PORT, 3002);
const HOST = process.env.HOST || '127.0.0.1';
const TIINGO_API_KEY = process.env.TIINGO_API_KEY;
const TIINGO_SCHEDULER_ENABLED = String(process.env.TIINGO_SCHEDULER_ENABLED || '').trim().toLowerCase() === 'true';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const TICK_INTERVAL = 1000;
const SCHEDULE_INTERVAL_MS = 60 * 60 * 1000;
const dbPath = process.env.TRADING_DB_PATH
  ? path.resolve(process.env.TRADING_DB_PATH)
  : path.join(__dirname, '..', 'data', 'trading.db');
const dbDir = path.dirname(dbPath);

const LOCAL_STOCKS = DEMO_STOCKS.map(({ symbol, name, exchange }) => ({
  symbol,
  name,
  exchange
}));

const SOURCE_PRIORITY_SQL = `CASE source
  WHEN 'tiingo-scheduled' THEN 1
  WHEN 'yfinance-bulk' THEN 2
  WHEN 'tiingo' THEN 3
  WHEN 'yahoo' THEN 4
  WHEN 'DEMO' THEN 100
  ELSE 50
END`;

const timeMachine = {
  mode: 'live',
  currentTime: new Date(),
  isPaused: true,
  speed: { value: 1, unit: 'day' },
  intervalId: null
};

let db;
let server;
let schedulerIntervalId = null;
let schedulerStartupTimeoutId = null;
let isRateLimited = false;
let rateLimitResetTime = null;
let isSchedulerRunning = false;
let backtestService = null;
let portfolioBacktestService = null;
let experimentService = null;
let marketDataProviderRegistry = null;
let marketDatasetService = null;
let tiingoCacheService = null;
let researchUniverseService = null;
let databaseReadOnly = false;
let marketDataCatalog = null;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalizePort(value, fallback) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

function parseAllowedOrigins() {
  return new Set(
    String(process.env.CORS_ORIGINS || '')
      .split(',')
      .map(origin => origin.trim().replace(/\/$/, ''))
      .filter(Boolean)
  );
}

const configuredOrigins = parseAllowedOrigins();

function isAllowedOrigin(origin) {
  if (!origin) return true;
  const normalized = origin.replace(/\/$/, '');
  if (configuredOrigins.has(normalized)) return true;

  try {
    const url = new URL(normalized);
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

app.disable('x-powered-by');

app.use((req, res, next) => {
  if (req.headers.origin && !isAllowedOrigin(req.headers.origin)) {
    return res.status(403).json({ error: 'Origin is not allowed' });
  }
  next();
});

app.use(cors({
  origin(origin, callback) {
    callback(null, isAllowedOrigin(origin));
  },
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Admin-Token']
}));
// CSV ingestion is explicitly bounded to 5 MiB by its adapter; the small
// envelope above that limit leaves room for the versioned JSON request.
app.use(express.json({ limit: '6mb' }));

function saveDB() {
  // Native SQLite commits changes incrementally. A full-file export is neither
  // needed nor desirable; checkpoints are handled when the connection closes.
}

function assertDatabaseWritable() {
  if (databaseReadOnly) {
    throw new ServiceError(
      409,
      'DATABASE_READ_ONLY',
      'Database mutations are unavailable because the database was initialized in read-only mode'
    );
  }
}

function queryAllFromConnection(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    const results = [];
    while (stmt.step()) results.push(stmt.getAsObject());
    return results;
  } finally {
    stmt.free();
  }
}

const CATALOG_TABLES = Object.freeze([
  'market_data_snapshots',
  'market_datasets',
  'market_dataset_revisions',
  'market_dataset_bars',
  'research_universe_definitions',
  'universe_acquisition_plans',
  'universe_acquisition_members',
  'universe_snapshots'
]);

function queryAllFromCatalog(sql, params = []) {
  const stmt = db.prepareCatalog(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    const results = [];
    while (stmt.step()) results.push(stmt.getAsObject());
    return results;
  } finally {
    stmt.free();
  }
}

function catalogEligibleQuery(sql) {
  const source = String(sql).trim();
  return marketDataCatalog
    && /^(SELECT|WITH)\b/i.test(source)
    && CATALOG_TABLES.some(table => new RegExp(`\\b${table}\\b`).test(source))
    && !source.includes(`${CATALOG_ALIAS}.`);
}

function mergeCatalogRows(primary, catalog, sql) {
  if (!catalog.length) return primary;
  if (!primary.length) return catalog;
  if (/\b(COUNT|MIN|MAX|SUM|AVG)\s*\(/i.test(sql) && primary.length === 1 && catalog.length === 1) {
    const primaryValues = Object.values(primary[0]);
    const catalogValues = Object.values(catalog[0]);
    const primaryHasEvidence = primaryValues.some(value => value != null && Number(value) !== 0);
    const catalogHasEvidence = catalogValues.some(value => value != null && Number(value) !== 0);
    if (!primaryHasEvidence && catalogHasEvidence) return catalog;
    return primary;
  }
  const merged = [];
  const seen = new Set();
  for (const row of [...primary, ...catalog]) {
    const identity = row.id == null ? JSON.stringify(row) : `id:${row.id}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    merged.push(row);
  }
  return merged;
}

function queryAll(sql, params = []) {
  const primary = queryAllFromConnection(sql, params);
  if (!catalogEligibleQuery(sql)) return primary;
  const catalog = queryAllFromCatalog(sql, params);
  return mergeCatalogRows(primary, catalog, sql);
}

function queryOne(sql, params = []) {
  return queryAll(sql, params)[0] || null;
}

function runSQL(sql, params = []) {
  assertDatabaseWritable();
  db.run(sql, params);
  return { changes: db.getRowsModified() };
}

function lastInsertId() {
  return Number(queryOne('SELECT last_insert_rowid() AS id').id);
}

function withTransaction(work) {
  assertDatabaseWritable();
  let transactionStarted = false;
  try {
    db.run('BEGIN IMMEDIATE TRANSACTION');
    transactionStarted = true;
    const result = work();
    if (result && typeof result.then === 'function') {
      throw new Error('Database transaction callbacks must be synchronous');
    }
    db.run('COMMIT');
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      try {
        db.run('ROLLBACK');
      } catch (rollbackError) {
        console.error('Database rollback failed:', rollbackError.message);
      }
    }
    throw error;
  }
}

function backupBeforeNativeMigration() {
  if (!fs.existsSync(dbPath)) return null;
  const backupPath = `${dbPath}.pre-native-sqlite-backup`;
  if (!fs.existsSync(backupPath)) fs.copyFileSync(dbPath, backupPath, fs.constants.COPYFILE_EXCL);
  return backupPath;
}

function roundCurrency(value) {
  return Number(Number(value).toFixed(2));
}

function roundPrice(value) {
  return Number(Number(value).toFixed(4));
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function normalizeSymbol(value) {
  const symbol = String(value || '').trim().toUpperCase();
  return /^[A-Z0-9.^-]{1,15}$/.test(symbol) ? symbol : null;
}

function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && isoDate(parsed) === value;
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDate(date);
}

function preferredPriceRows(symbol, throughDate, limit = 2) {
  return queryAll(`
    WITH ranked AS (
      SELECT
        id,
        symbol,
        substr(timestamp, 1, 10) AS trading_date,
        timestamp,
        timeframe,
        open,
        high,
        low,
        close,
        volume,
        source,
        provenance,
        ROW_NUMBER() OVER (
          PARTITION BY timestamp, timeframe
          ORDER BY ${SOURCE_PRIORITY_SQL}, id DESC
        ) AS source_rank
      FROM price_cache
      WHERE symbol = ?
        AND timeframe = '1d'
        AND substr(timestamp, 1, 10) <= ?
    )
    SELECT id, symbol, trading_date, timestamp, timeframe,
           open, high, low, close, volume, source, provenance
    FROM ranked
    WHERE source_rank = 1
    ORDER BY timestamp DESC
    LIMIT ?
  `, [symbol, throughDate, limit]);
}

function preferredHistoryRows(symbol, startDate, endDate, timeframe = '1d') {
  return queryAll(`
    WITH ranked AS (
      SELECT
        id,
        symbol,
        substr(timestamp, 1, 10) AS trading_date,
        timestamp,
        timeframe,
        open,
        high,
        low,
        close,
        volume,
        source,
        provenance,
        ROW_NUMBER() OVER (
          PARTITION BY timestamp, timeframe
          ORDER BY ${SOURCE_PRIORITY_SQL}, id DESC
        ) AS source_rank
      FROM price_cache
      WHERE symbol = ?
        AND timeframe = ?
        AND substr(timestamp, 1, 10) >= ?
        AND substr(timestamp, 1, 10) <= ?
    )
    SELECT id, symbol, trading_date, timestamp, timeframe,
           open, high, low, close, volume, source, provenance
    FROM ranked
    WHERE source_rank = 1
    ORDER BY timestamp ASC
  `, [symbol, timeframe, startDate, endDate]);
}

function parseProvenance(value) {
  try {
    return value ? JSON.parse(value) : {};
  } catch {
    return { raw: String(value) };
  }
}

function normalizedMarketBars({ symbol, startDate, endDate, timeframe }) {
  return preferredHistoryRows(symbol, startDate, endDate, timeframe).map(row => ({
    contract: 'MarketBar',
    version: 1,
    symbol: row.symbol,
    timestamp: row.timestamp,
    timeframe: row.timeframe,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume),
    source: row.source,
    provenance: parseProvenance(row.provenance)
  }));
}

function getSimulationDate() {
  return timeMachine.mode === 'live' ? new Date() : new Date(timeMachine.currentTime);
}

function getSimulationDateString() {
  return isoDate(getSimulationDate());
}

function getSimulationTimestamp() {
  return getSimulationDate().toISOString();
}

function getTimeMachineStatus() {
  return {
    mode: timeMachine.mode,
    currentTime: getSimulationTimestamp(),
    isPaused: timeMachine.mode === 'live' ? true : timeMachine.isPaused,
    speed: { ...timeMachine.speed }
  };
}

function getCurrentPrice(symbol) {
  const row = preferredPriceRows(symbol, getSimulationDateString(), 1)[0];
  const price = Number(row?.close);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function serializePosition(position) {
  return {
    ...position,
    id: Number(position.id),
    portfolio_id: Number(position.portfolio_id),
    quantity: Number(position.quantity),
    average_cost: Number(position.average_cost)
  };
}

function serializeOrder(order) {
  if (!order) return null;
  return {
    ...order,
    id: Number(order.id),
    portfolio_id: Number(order.portfolio_id),
    quantity: Number(order.quantity),
    price: order.price == null ? null : Number(order.price),
    execution_price: order.execution_price == null ? null : Number(order.execution_price)
  };
}

function serializeTransaction(transaction) {
  if (!transaction) return null;
  return {
    ...transaction,
    id: Number(transaction.id),
    portfolio_id: Number(transaction.portfolio_id),
    quantity: Number(transaction.quantity),
    price: Number(transaction.price),
    fee: Number(transaction.fee),
    spread_cost: Number(transaction.spread_cost),
    sec_fee: Number(transaction.sec_fee),
    total: Number(transaction.total)
  };
}

function getPortfolioSnapshot() {
  const portfolio = queryOne('SELECT * FROM portfolios WHERE id = 1');
  if (!portfolio) throw new Error('Default portfolio is missing');
  return {
    id: Number(portfolio.id),
    cash_balance: roundCurrency(portfolio.cash_balance),
    positions: queryAll(
      'SELECT * FROM positions WHERE portfolio_id = 1 ORDER BY symbol ASC'
    ).map(serializePosition),
    created_at: portfolio.created_at,
    reset_at: portfolio.reset_at
  };
}

function refreshDemoPriceDataIfNeeded({ silent = false } = {}) {
  const storedVersion = Number(queryOne(
    "SELECT value FROM app_metadata WHERE key = 'DEMO_DATA_VERSION'"
  )?.value || 0);
  const demoRowCount = Number(queryOne(
    "SELECT COUNT(*) AS count FROM price_cache WHERE source = 'DEMO'"
  )?.count || 0);
  if (storedVersion >= DEMO_DATA_VERSION && demoRowCount > 0) return 0;

  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setUTCFullYear(start.getUTCFullYear() - 3);
  const rows = generateDemoCandles({
    startDate: isoDate(start),
    endDate: isoDate(end)
  });
  let transactionStarted = false;
  let insert;

  try {
    db.run('BEGIN IMMEDIATE TRANSACTION');
    transactionStarted = true;
    db.run("DELETE FROM price_cache WHERE source = 'DEMO'");
    insert = db.prepare(`
      INSERT INTO price_cache (
        symbol, date, timestamp, timeframe, open, high, low, close, volume, source, provenance
      ) VALUES (?, ?, ?, '1d', ?, ?, ?, ?, ?, 'DEMO', ?)
    `);
    for (const row of rows) {
      insert.run([
        row.symbol,
        row.date,
        `${row.date}T00:00:00.000Z`,
        row.open,
        row.high,
        row.low,
        row.close,
        row.volume,
        JSON.stringify({
          provider: 'deterministic-demo-generator',
          datasetVersion: DEMO_DATA_VERSION,
          seeded: true
        })
      ]);
    }
    insert.free();
    insert = null;
    db.run(`
      INSERT INTO app_metadata (key, value)
      VALUES ('DEMO_DATA_VERSION', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `, [String(DEMO_DATA_VERSION)]);
    db.run('COMMIT');
    transactionStarted = false;
  } catch (error) {
    if (insert) insert.free();
    if (transactionStarted) db.run('ROLLBACK');
    throw error;
  }

  if (!silent) {
    console.log(
      `[Data] Migrated DEMO feed from v${storedVersion || 'none'} to v${DEMO_DATA_VERSION}; `
        + `replaced ${demoRowCount} DEMO rows with ${rows.length} realistic deterministic rows.`
    );
  }
  return rows.length;
}

async function initDB({
  silent = false,
  readOnly = false,
  backgroundWork = true,
  tiingoFetchImpl = fetch,
  tiingoApiKey = () => TIINGO_API_KEY,
  tiingoNow = () => new Date()
} = {}) {
  databaseReadOnly = readOnly === true;
  if (!databaseReadOnly && !fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });
  const databaseExists = fs.existsSync(dbPath);
  if (!databaseReadOnly && databaseExists) backupBeforeNativeMigration();
  const ephemeralReadOnly = databaseReadOnly && !databaseExists;
  db = createNativeDatabase(ephemeralReadOnly ? ':memory:' : dbPath, {
    readonly: databaseReadOnly && databaseExists,
    fileMustExist: databaseReadOnly && databaseExists,
    wal: !databaseReadOnly
  });

  if (!databaseReadOnly || ephemeralReadOnly) db.run(`
    CREATE TABLE IF NOT EXISTS portfolios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER DEFAULT 1,
      cash_balance REAL NOT NULL DEFAULT 10000,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reset_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      portfolio_id INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      quantity REAL NOT NULL,
      average_cost REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (portfolio_id) REFERENCES portfolios(id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      portfolio_id INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
      type TEXT NOT NULL CHECK(type IN ('market', 'limit', 'stop')),
      quantity REAL NOT NULL,
      price REAL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'filled', 'cancelled')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      filled_at DATETIME,
      FOREIGN KEY (portfolio_id) REFERENCES portfolios(id)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      portfolio_id INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      quantity REAL NOT NULL,
      price REAL NOT NULL,
      fee REAL NOT NULL DEFAULT 0,
      spread_cost REAL NOT NULL DEFAULT 0,
      sec_fee REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (portfolio_id) REFERENCES portfolios(id)
    );

    CREATE TABLE IF NOT EXISTS price_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume REAL,
      source TEXT DEFAULT 'tiingo',
      timestamp TEXT,
      timeframe TEXT NOT NULL DEFAULT '1d',
      provenance TEXT NOT NULL DEFAULT '{}',
      UNIQUE(symbol, date, source)
    );

    CREATE TABLE IF NOT EXISTS app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const migrations = [
    `ALTER TABLE transactions ADD COLUMN sec_fee REAL NOT NULL DEFAULT 0`,
    `ALTER TABLE transactions ADD COLUMN total REAL NOT NULL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN execution_price REAL`,
    `ALTER TABLE orders ADD COLUMN cancelled_reason TEXT`
  ];
  if (!databaseReadOnly || ephemeralReadOnly) {
    for (const migration of migrations) {
      try {
        db.run(migration);
      } catch (error) {
        if (!/duplicate column name/i.test(error.message)) throw error;
      }
    }

    applyBacktestSchema(db);
    applyTiingoCacheSchema(db);
    applyResearchUniverseSchema(db);

    db.run('CREATE INDEX IF NOT EXISTS idx_price_cache_symbol ON price_cache(symbol)');
    db.run('CREATE INDEX IF NOT EXISTS idx_price_cache_date ON price_cache(date)');
    db.run('CREATE INDEX IF NOT EXISTS idx_orders_pending ON orders(status, symbol)');
  }

  if (!databaseReadOnly) {
    if (!queryOne('SELECT id FROM portfolios WHERE id = 1')) {
      db.run('INSERT INTO portfolios (id, user_id, cash_balance) VALUES (1, 1, 10000)');
    }
    refreshDemoPriceDataIfNeeded({ silent });
  }

  backtestService = createBacktestService({
    queryAll,
    queryOne,
    runSQL,
    write: withTransaction,
    loadMarketBars: normalizedMarketBars,
    seedExamples: !databaseReadOnly
  });
  portfolioBacktestService = createPortfolioBacktestService({
    queryAll,
    queryOne,
    runSQL,
    write: withTransaction,
    backtestService
  });
  tiingoCacheService = createTiingoCacheService({
    queryAll,
    queryOne,
    runSQL,
    write: withTransaction,
    fetchImpl: tiingoFetchImpl,
    apiKey: tiingoApiKey,
    now: tiingoNow,
    schedulerEnabled: TIINGO_SCHEDULER_ENABLED
  });
  marketDataProviderRegistry = new MarketDataProviderRegistry([
    createDemoMarketDataProvider(),
    createCsvMarketDataProvider(),
    createTiingoMarketDataProvider({ cacheService: tiingoCacheService })
  ]);
  marketDatasetService = createMarketDatasetService({
    queryAll,
    queryOne,
    runSQL,
    write: withTransaction,
    providerRegistry: marketDataProviderRegistry,
    backtestService
  });
  researchUniverseService = createResearchUniverseService({
    queryAll,
    queryOne,
    runSQL,
    write: withTransaction,
    datasetService: marketDatasetService,
    tiingoCacheService
  });
  if (!databaseReadOnly) {
    marketDatasetService.compactLegacyRevisionBars();
    compactLegacyExperimentEvidence({
      queryAll,
      queryOne,
      runSQL,
      write: withTransaction
    });
    const demoRange = queryOne("SELECT MIN(substr(timestamp, 1, 10)) AS start_date, MAX(substr(timestamp, 1, 10)) AS end_date FROM price_cache WHERE source = 'DEMO' AND symbol = 'AAPL'");
    if (demoRange?.start_date && demoRange?.end_date) {
      await marketDatasetService.ensureDefaultDemoDataset({ startDate: demoRange.start_date, endDate: demoRange.end_date });
    }
  }
  experimentService = createExperimentService({
    queryAll,
    queryOne,
    runSQL,
    write: withTransaction,
    backtestService,
    universeService: researchUniverseService,
    autoStart: !databaseReadOnly && backgroundWork,
    recoverOnStart: !databaseReadOnly && backgroundWork
  });
  if (!silent) console.log(`Database initialized: ${dbPath}`);
}

function getBacktestService() {
  if (!backtestService) throw new Error('Database has not been initialized');
  return backtestService;
}

function getPortfolioBacktestService() {
  if (!portfolioBacktestService) throw new Error('Database has not been initialized');
  return portfolioBacktestService;
}

function getExperimentService() {
  if (!experimentService) throw new Error('Database has not been initialized');
  return experimentService;
}

function getMarketDatasetService() {
  if (!marketDatasetService) throw new Error('Database has not been initialized');
  return marketDatasetService;
}

function getTiingoCacheService() {
  if (!tiingoCacheService) throw new Error('Database has not been initialized');
  return tiingoCacheService;
}

function getResearchUniverseService() {
  if (!researchUniverseService) throw new Error('Database has not been initialized');
  return researchUniverseService;
}

function attachMarketDataCatalog(catalogPath) {
  if (!db) throw new Error('Database has not been initialized');
  marketDataCatalog = db.attachReadOnlyCatalog(catalogPath);
  return { ...marketDataCatalog };
}

function detachMarketDataCatalog() {
  if (!db) return;
  db.detachCatalog();
  marketDataCatalog = null;
}

async function closeDatabase() {
  if (!db) return;
  await experimentService?.stop();
  experimentService = null;
  marketDatasetService = null;
  marketDataProviderRegistry = null;
  tiingoCacheService = null;
  researchUniverseService = null;
  marketDataCatalog = null;
  db.close();
  db = null;
  backtestService = null;
  portfolioBacktestService = null;
  databaseReadOnly = false;
}

function pendingBuyReservation() {
  return queryAll(`
    SELECT quantity, price, side
    FROM orders
    WHERE portfolio_id = 1 AND status = 'pending' AND side = 'buy' AND price IS NOT NULL
  `).reduce((sum, order) => {
    const tradeValue = Number(order.quantity) * Number(order.price);
    const fees = calculateFees(Number(order.quantity), Number(order.price), 'buy');
    return sum + tradeValue + fees.totalFees;
  }, 0);
}

function pendingSellReservation(symbol) {
  return Number(queryOne(`
    SELECT COALESCE(SUM(quantity), 0) AS quantity
    FROM orders
    WHERE portfolio_id = 1 AND status = 'pending' AND side = 'sell' AND symbol = ?
  `, [symbol])?.quantity || 0);
}

function placementCapacityError(order, referencePrice) {
  if (order.side === 'buy') {
    const portfolio = queryOne('SELECT cash_balance FROM portfolios WHERE id = 1');
    const fees = calculateFees(order.quantity, referencePrice, order.side);
    const required = roundCurrency(order.quantity * referencePrice + fees.totalFees);
    const available = roundCurrency(Number(portfolio.cash_balance) - pendingBuyReservation());
    if (available + 0.00001 < required) {
      return `Insufficient available cash: order requires $${required.toFixed(2)}, $${Math.max(0, available).toFixed(2)} is available`;
    }
    return null;
  }

  const position = queryOne(
    'SELECT quantity FROM positions WHERE portfolio_id = 1 AND symbol = ?',
    [order.symbol]
  );
  const available = Number(position?.quantity || 0) - pendingSellReservation(order.symbol);
  if (available + 1e-10 < order.quantity) {
    return `Insufficient available shares: order requires ${order.quantity}, ${Math.max(0, available)} is available`;
  }
  return null;
}

function executionCapacityError(order, executionPrice) {
  const fees = calculateFees(order.quantity, executionPrice, order.side);
  const tradeValue = order.quantity * executionPrice;

  if (order.side === 'buy') {
    const cash = Number(queryOne('SELECT cash_balance FROM portfolios WHERE id = 1').cash_balance);
    const required = roundCurrency(tradeValue + fees.totalFees);
    if (cash + 0.00001 < required) return 'Insufficient cash at execution';
    return null;
  }

  const position = queryOne(
    'SELECT quantity FROM positions WHERE portfolio_id = 1 AND symbol = ?',
    [order.symbol]
  );
  if (Number(position?.quantity || 0) + 1e-10 < order.quantity) {
    return 'Insufficient shares at execution';
  }
  if (roundCurrency(tradeValue - fees.totalFees) <= 0) {
    return 'Trade proceeds do not cover fees';
  }
  return null;
}

function executeOrderInTransaction(order, executionPrice, timestamp) {
  const price = Number(executionPrice);
  if (!Number.isFinite(price) || price <= 0) throw new HttpError(400, 'A valid execution price is required');

  const freshOrder = queryOne(
    "SELECT * FROM orders WHERE id = ? AND portfolio_id = 1 AND status = 'pending'",
    [order.id]
  );
  if (!freshOrder) throw new HttpError(409, 'Order is no longer pending');

  const normalizedOrder = {
    ...freshOrder,
    quantity: Number(freshOrder.quantity),
    price: freshOrder.price == null ? null : Number(freshOrder.price)
  };
  const capacityError = executionCapacityError(normalizedOrder, price);
  if (capacityError) throw new HttpError(409, capacityError);

  const tradeValue = normalizedOrder.quantity * price;
  const fees = calculateFees(normalizedOrder.quantity, price, normalizedOrder.side);
  const total = roundCurrency(normalizedOrder.side === 'buy'
    ? tradeValue + fees.totalFees
    : tradeValue - fees.totalFees);

  if (normalizedOrder.side === 'buy') {
    runSQL('UPDATE portfolios SET cash_balance = ROUND(cash_balance - ?, 2) WHERE id = 1', [total]);
    const position = queryOne(
      'SELECT * FROM positions WHERE portfolio_id = 1 AND symbol = ?',
      [normalizedOrder.symbol]
    );
    if (position) {
      const oldQuantity = Number(position.quantity);
      const newQuantity = oldQuantity + normalizedOrder.quantity;
      const newAverageCost = (
        oldQuantity * Number(position.average_cost) + total
      ) / newQuantity;
      runSQL(
        'UPDATE positions SET quantity = ?, average_cost = ? WHERE id = ?',
        [newQuantity, newAverageCost, position.id]
      );
    } else {
      runSQL(`
        INSERT INTO positions (portfolio_id, symbol, quantity, average_cost, created_at)
        VALUES (1, ?, ?, ?, ?)
      `, [normalizedOrder.symbol, normalizedOrder.quantity, total / normalizedOrder.quantity, timestamp]);
    }
  } else {
    const position = queryOne(
      'SELECT * FROM positions WHERE portfolio_id = 1 AND symbol = ?',
      [normalizedOrder.symbol]
    );
    const remaining = Number(position.quantity) - normalizedOrder.quantity;
    runSQL('UPDATE portfolios SET cash_balance = ROUND(cash_balance + ?, 2) WHERE id = 1', [total]);
    if (remaining <= 1e-10) {
      runSQL('DELETE FROM positions WHERE id = ?', [position.id]);
    } else {
      runSQL('UPDATE positions SET quantity = ? WHERE id = ?', [remaining, position.id]);
    }
  }

  runSQL(`
    INSERT INTO transactions (
      portfolio_id, symbol, side, quantity, price, fee, spread_cost, sec_fee, total, timestamp
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    normalizedOrder.symbol,
    normalizedOrder.side,
    normalizedOrder.quantity,
    price,
    fees.commission,
    fees.spreadCost,
    fees.secFee,
    total,
    timestamp
  ]);
  const transactionId = lastInsertId();

  runSQL(`
    UPDATE orders
    SET status = 'filled', execution_price = ?, filled_at = ?, cancelled_reason = NULL
    WHERE id = ?
  `, [price, timestamp, normalizedOrder.id]);

  return {
    order: serializeOrder(queryOne('SELECT * FROM orders WHERE id = ?', [normalizedOrder.id])),
    transaction: serializeTransaction(queryOne('SELECT * FROM transactions WHERE id = ?', [transactionId]))
  };
}

function executeTriggeredOrder(order, currentPrice) {
  return withTransaction(() => {
    const freshOrder = queryOne(
      "SELECT * FROM orders WHERE id = ? AND portfolio_id = 1 AND status = 'pending'",
      [order.id]
    );
    if (!freshOrder) return { skipped: true, reason: 'Order is no longer pending' };

    const capacityError = executionCapacityError({
      ...freshOrder,
      quantity: Number(freshOrder.quantity)
    }, currentPrice);

    if (capacityError) {
      runSQL(`
        UPDATE orders
        SET status = 'cancelled', cancelled_reason = ?
        WHERE id = ?
      `, [capacityError, freshOrder.id]);
      return {
        cancelled: true,
        reason: capacityError,
        order: serializeOrder(queryOne('SELECT * FROM orders WHERE id = ?', [freshOrder.id]))
      };
    }

    return executeOrderInTransaction(freshOrder, currentPrice, getSimulationTimestamp());
  });
}

function checkPendingOrders(symbol, currentPrice) {
  const simulationTimestamp = getSimulationTimestamp();
  const pendingOrders = queryAll(`
    SELECT *
    FROM orders
    WHERE portfolio_id = 1
      AND symbol = ?
      AND status = 'pending'
      AND datetime(created_at) <= datetime(?)
    ORDER BY id ASC
  `, [symbol, simulationTimestamp]);

  const results = [];
  for (const order of pendingOrders) {
    const normalized = {
      ...order,
      quantity: Number(order.quantity),
      price: Number(order.price)
    };
    if (shouldTriggerOrder(normalized, currentPrice)) {
      try {
        results.push(executeTriggeredOrder(normalized, currentPrice));
      } catch (error) {
        console.error(`Pending order ${order.id} execution failed:`, error.message);
        results.push({ orderId: Number(order.id), error: error.message });
      }
    }
  }
  return results;
}

function checkAllPendingOrders() {
  const symbols = queryAll(`
    SELECT DISTINCT symbol
    FROM orders
    WHERE portfolio_id = 1 AND status = 'pending'
      AND datetime(created_at) <= datetime(?)
  `, [getSimulationTimestamp()]);
  const results = [];
  for (const { symbol } of symbols) {
    const currentPrice = getCurrentPrice(symbol);
    if (currentPrice) results.push(...checkPendingOrders(symbol, currentPrice));
  }
  return results;
}

function advanceTime() {
  const { value, unit } = timeMachine.speed;
  const milliseconds = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000
  };
  const next = new Date(timeMachine.currentTime.getTime() + value * milliseconds[unit]);
  const now = new Date();
  if (next >= now) {
    timeMachine.currentTime = now;
    timeMachine.isPaused = true;
    stopPlayback();
    return;
  }
  timeMachine.currentTime = next;
}

function startPlayback() {
  stopPlayback();
  timeMachine.intervalId = setInterval(() => {
    if (timeMachine.mode !== 'historical' || timeMachine.isPaused) return;
    advanceTime();
    checkAllPendingOrders();
  }, TICK_INTERVAL);
}

function stopPlayback() {
  if (timeMachine.intervalId) clearInterval(timeMachine.intervalId);
  timeMachine.intervalId = null;
}

app.get('/api/portfolio', (req, res, next) => {
  try {
    res.json(getPortfolioSnapshot());
  } catch (error) {
    next(error);
  }
});

app.post('/api/portfolio/reset', (req, res, next) => {
  try {
    const portfolio = withTransaction(() => {
      runSQL('DELETE FROM positions WHERE portfolio_id = 1');
      runSQL('DELETE FROM orders WHERE portfolio_id = 1');
      runSQL('DELETE FROM transactions WHERE portfolio_id = 1');
      runSQL(
        'UPDATE portfolios SET cash_balance = 10000, reset_at = ? WHERE id = 1',
        [getSimulationTimestamp()]
      );
      return getPortfolioSnapshot();
    });
    res.json({
      message: 'Portfolio reset to $10,000',
      ...portfolio,
      portfolio,
      orders: [],
      transactions: []
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/timemachine/status', (req, res) => {
  res.json(getTimeMachineStatus());
});

app.post('/api/timemachine/set', (req, res, next) => {
  try {
    const { mode, datetime } = req.body || {};
    if (mode === 'live') {
      stopPlayback();
      timeMachine.mode = 'live';
      timeMachine.currentTime = new Date();
      timeMachine.isPaused = true;
    } else if (mode === 'historical') {
      const parsed = new Date(datetime);
      if (!datetime || !Number.isFinite(parsed.getTime())) {
        throw new HttpError(400, 'A valid datetime is required for historical mode');
      }
      if (parsed > new Date()) throw new HttpError(400, 'Historical datetime cannot be in the future');
      stopPlayback();
      timeMachine.mode = 'historical';
      timeMachine.currentTime = parsed;
      timeMachine.isPaused = true;
    } else {
      throw new HttpError(400, 'Mode must be "live" or "historical"');
    }
    res.json(getTimeMachineStatus());
  } catch (error) {
    next(error);
  }
});

app.post('/api/timemachine/speed', (req, res, next) => {
  try {
    const value = Number(req.body?.value);
    const unit = req.body?.unit;
    if (!Number.isInteger(value) || value < 1 || value > 10_000) {
      throw new HttpError(400, 'Speed value must be an integer from 1 to 10000');
    }
    if (!['second', 'minute', 'hour', 'day', 'week', 'month'].includes(unit)) {
      throw new HttpError(400, 'Invalid speed unit');
    }
    timeMachine.speed = { value, unit };
    res.json(getTimeMachineStatus());
  } catch (error) {
    next(error);
  }
});

app.post('/api/timemachine/pause', (req, res) => {
  timeMachine.isPaused = true;
  stopPlayback();
  res.json(getTimeMachineStatus());
});

app.post('/api/timemachine/resume', (req, res) => {
  if (timeMachine.mode === 'historical') {
    timeMachine.isPaused = false;
    startPlayback();
  }
  res.json(getTimeMachineStatus());
});

app.post('/api/timemachine/tick', (req, res) => {
  let executions = [];
  if (timeMachine.mode === 'historical') {
    advanceTime();
    executions = checkAllPendingOrders();
  }
  res.json({ ...getTimeMachineStatus(), executions });
});

function localSearchResults(query) {
  const normalized = query.toUpperCase();
  const results = LOCAL_STOCKS
    .filter(stock => stock.symbol.includes(normalized) || stock.name.toUpperCase().includes(normalized))
    .map(({ symbol, name, exchange }) => ({ symbol, name, exchange, source: 'DEMO' }));

  const cachedSymbols = queryAll(`
    SELECT symbol,
      CASE WHEN SUM(CASE WHEN source != 'DEMO' THEN 1 ELSE 0 END) > 0 THEN 'cached' ELSE 'DEMO' END AS source
    FROM price_cache
    GROUP BY symbol
    ORDER BY symbol
  `);
  for (const item of cachedSymbols) {
    if (!String(item.symbol).includes(normalized)) continue;
    if (results.some(result => result.symbol === item.symbol)) continue;
    results.push({
      symbol: item.symbol,
      name: `${item.symbol} (cached market data)`,
      exchange: 'Cached',
      source: item.source
    });
  }
  const tiingoSymbols = queryAll('SELECT DISTINCT symbol FROM tiingo_cache_bars ORDER BY symbol');
  for (const item of tiingoSymbols) {
    if (!String(item.symbol).includes(normalized)) continue;
    const existing = results.find(result => result.symbol === item.symbol);
    if (existing) {
      existing.source = 'tiingo-cache';
      existing.name = `${item.symbol} (Tiingo local cache)`;
      existing.exchange = 'Cached';
      continue;
    }
    results.push({ symbol: item.symbol, name: `${item.symbol} (Tiingo local cache)`, exchange: 'Cached', source: 'tiingo-cache' });
  }
  return results.slice(0, 15);
}

app.get('/api/stocks/search', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query) return res.json({ results: [], source: 'local' });
  if (query.length > 64) return res.status(400).json({ error: 'Search query is too long' });

  const localResults = localSearchResults(query);
  return res.json({
    results: localResults,
    source: 'local-only',
    demo: localResults.some(result => result.source === 'DEMO'),
    hint: 'Ticker search is local-only so it never consumes Tiingo quota. Sync a symbol explicitly from Datasets.'
  });
});

app.get('/api/stocks/:symbol/history', (req, res, next) => {
  try {
    const symbol = normalizeSymbol(req.params.symbol);
    if (!symbol) throw new HttpError(400, 'Invalid ticker symbol');

    const simulationEnd = getSimulationDateString();
    const requestedTo = req.query.to == null ? simulationEnd : String(req.query.to);
    const requestedFrom = req.query.from == null ? null : String(req.query.from);
    if (!isValidIsoDate(requestedTo) || (requestedFrom && !isValidIsoDate(requestedFrom))) {
      throw new HttpError(400, 'Dates must use YYYY-MM-DD format');
    }

    const endDate = requestedTo > simulationEnd ? simulationEnd : requestedTo;
    const startDate = requestedFrom || addDays(endDate, -365);
    if (startDate > endDate) throw new HttpError(400, 'The from date must not be after the to date');

    const rows = preferredHistoryRows(symbol, startDate, endDate);
    if (rows.length === 0) {
      throw new HttpError(404, `No market data is available for ${symbol} in that date range`);
    }

    const sources = [...new Set(rows.map(row => row.source))];
    res.json({
      symbol,
      data: rows.map(row => ({
        date: row.trading_date,
        timestamp: row.timestamp,
        timeframe: row.timeframe,
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: Number(row.volume),
        source: row.source,
        provenance: parseProvenance(row.provenance)
      })),
      source: sources.length === 1 ? sources[0] : 'mixed',
      demo: sources.length === 1 && sources[0] === 'DEMO',
      cachedDays: rows.length,
      dateRange: { start: rows[0].trading_date, end: rows[rows.length - 1].trading_date },
      truncated: requestedTo > simulationEnd || timeMachine.mode === 'historical',
      mode: timeMachine.mode
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/stocks/:symbol/quote', (req, res, next) => {
  try {
    const symbol = normalizeSymbol(req.params.symbol);
    if (!symbol) throw new HttpError(400, 'Invalid ticker symbol');
    const rows = preferredPriceRows(symbol, getSimulationDateString(), 2);
    if (rows.length === 0) throw new HttpError(404, `No market data is available for ${symbol}`);

    const current = rows[0];
    const previous = rows[1];
    const price = Number(current.close);
    const prevClose = previous ? Number(previous.close) : null;
    const change = prevClose == null ? null : roundPrice(price - prevClose);
    const changePercent = prevClose ? roundPrice(((price - prevClose) / prevClose) * 100) : null;

    res.json({
      symbol,
      price,
      high: Number(current.high),
      low: Number(current.low),
      open: Number(current.open),
      prevClose,
      change,
      changePercent,
      date: current.trading_date,
      timestamp: getSimulationTimestamp(),
      source: current.source,
      demo: current.source === 'DEMO',
      mode: timeMachine.mode
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/orders', (req, res, next) => {
  try {
    const status = req.query.status;
    if (status != null && !['pending', 'filled', 'cancelled'].includes(status)) {
      throw new HttpError(400, 'Invalid order status');
    }
    const orders = status
      ? queryAll(
        'SELECT * FROM orders WHERE portfolio_id = 1 AND status = ? ORDER BY id DESC',
        [status]
      )
      : queryAll('SELECT * FROM orders WHERE portfolio_id = 1 ORDER BY id DESC');
    res.json({ orders: orders.map(serializeOrder) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/orders', (req, res, next) => {
  try {
    const validation = validateOrderInput(req.body || {});
    if (!validation.ok) throw new HttpError(400, validation.error);
    const requestedOrder = validation.value;
    const currentPrice = getCurrentPrice(requestedOrder.symbol);
    if (!currentPrice) {
      throw new HttpError(400, `A valid quote is required before trading ${requestedOrder.symbol}`);
    }

    const referencePrice = requestedOrder.type === 'market'
      ? currentPrice
      : requestedOrder.price;
    const capacityError = placementCapacityError(requestedOrder, referencePrice);
    if (capacityError) throw new HttpError(409, capacityError);

    const timestamp = getSimulationTimestamp();
    const result = withTransaction(() => {
      runSQL(`
        INSERT INTO orders (
          portfolio_id, symbol, side, type, quantity, price, status, created_at
        ) VALUES (1, ?, ?, ?, ?, ?, 'pending', ?)
      `, [
        requestedOrder.symbol,
        requestedOrder.side,
        requestedOrder.type,
        requestedOrder.quantity,
        requestedOrder.type === 'market' ? currentPrice : requestedOrder.price,
        timestamp
      ]);
      const orderId = lastInsertId();
      let order = queryOne('SELECT * FROM orders WHERE id = ?', [orderId]);
      let transaction = null;

      const executesNow = requestedOrder.type === 'market'
        || shouldTriggerOrder({ ...order, quantity: Number(order.quantity), price: Number(order.price) }, currentPrice);
      if (executesNow) {
        const execution = executeOrderInTransaction(order, currentPrice, timestamp);
        order = execution.order;
        transaction = execution.transaction;
      } else {
        order = serializeOrder(order);
      }

      return { order, transaction, portfolio: getPortfolioSnapshot() };
    });

    res.status(result.transaction ? 200 : 201).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.post('/api/orders/calculate-fees', (req, res, next) => {
  try {
    const quantity = Number(req.body?.quantity);
    const price = Number(req.body?.price);
    const side = req.body?.side;
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0) {
      throw new HttpError(400, 'Quantity and price must be positive numbers');
    }
    if (!['buy', 'sell'].includes(side)) throw new HttpError(400, 'Side must be "buy" or "sell"');
    const fees = calculateFees(quantity, price, side);
    const tradeValue = roundCurrency(quantity * price);
    const total = roundCurrency(side === 'buy'
      ? tradeValue + fees.totalFees
      : tradeValue - fees.totalFees);
    res.json({ tradeValue, fees, total });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/orders/:id', (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid order id');
    const result = withTransaction(() => {
      const order = queryOne('SELECT * FROM orders WHERE id = ? AND portfolio_id = 1', [id]);
      if (!order) throw new HttpError(404, 'Order not found');
      if (order.status !== 'pending') throw new HttpError(409, 'Only pending orders can be cancelled');
      runSQL(`
        UPDATE orders SET status = 'cancelled', cancelled_reason = 'Cancelled by user'
        WHERE id = ?
      `, [id]);
      return {
        order: serializeOrder(queryOne('SELECT * FROM orders WHERE id = ?', [id])),
        portfolio: getPortfolioSnapshot()
      };
    });
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.get('/api/transactions', (req, res, next) => {
  try {
    const limit = req.query.limit == null ? 100 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new HttpError(400, 'Limit must be an integer from 1 to 500');
    }
    const transactions = queryAll(
      'SELECT * FROM transactions WHERE portfolio_id = 1 ORDER BY id DESC LIMIT ?',
      [limit]
    ).map(serializeTransaction);
    res.json({ transactions });
  } catch (error) {
    next(error);
  }
});

app.post('/api/strategies/validate', (req, res, next) => {
  try {
    const result = getBacktestService().validateSource(req.body?.source);
    res.json({
      contract: 'StrategyCompilationResponse',
      version: 1,
      data: { compilation: result }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/strategies', (req, res, next) => {
  try {
    const result = getBacktestService().createStrategyVersion({ source: req.body?.source });
    res.status(result.created ? 201 : 200).json({
      contract: 'StrategyVersionResponse',
      version: 1,
      data: result
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/strategies', (req, res, next) => {
  try {
    res.json({
      contract: 'StrategyListResponse',
      version: 1,
      data: { strategies: getBacktestService().listStrategies() }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/strategies/:id/versions/:version', (req, res, next) => {
  try {
    res.json({
      contract: 'StrategyVersionResponse',
      version: 1,
      data: {
        strategy: getBacktestService().getStrategyVersion(
          String(req.params.id),
          Number(req.params.version)
        )
      }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/strategies/:id/versions/:version/backtests', (req, res, next) => {
  try {
    const run = getBacktestService().runSavedStrategy({
      ...req.body,
      strategyId: String(req.params.id),
      strategyVersion: Number(req.params.version)
    });
    res.status(201).json({
      contract: 'BacktestRunResponse',
      version: 2,
      data: { run }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/strategies/:id', (req, res, next) => {
  try {
    res.json({
      contract: 'StrategyResponse',
      version: 1,
      data: { strategy: getBacktestService().getStrategy(String(req.params.id)) }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/strategy-language/capabilities', (req, res) => {
  res.json({
    contract: 'TradingDslCapabilityResponse',
    version: 1,
    data: { capabilities: capabilityManifest() }
  });
});

app.get('/api/market-data/providers', (req, res, next) => {
  try {
    res.json({
      contract: 'MarketDataProviderCapabilityResponse',
      version: 1,
      data: { capabilities: getMarketDatasetService().capabilities() }
    });
  } catch (error) { next(error); }
});

app.get(['/api/tiingo/status', '/api/tiingo/cache/status'], (req, res, next) => {
  try {
    res.json({ contract: 'TiingoStatusResponse', version: 1, data: { status: getTiingoCacheService().cacheStatus() } });
  } catch (error) { next(error); }
});

app.get('/api/tiingo/budget/status', (req, res, next) => {
  try {
    res.json({ contract: 'TiingoBudgetStatusResponse', version: 1, data: { budget: getTiingoCacheService().budgetStatus() } });
  } catch (error) { next(error); }
});

app.get('/api/tiingo/cache/symbols', (req, res, next) => {
  try {
    const status = getTiingoCacheService().cacheStatus();
    res.json({ contract: 'TiingoCachedSymbolListResponse', version: 1, data: { symbols: status.cachedSymbols, lastCompletedSession: status.lastCompletedSession } });
  } catch (error) { next(error); }
});

app.post('/api/tiingo/estimate', (req, res, next) => {
  try {
    const estimate = getTiingoCacheService().estimate(req.body || {});
    res.json({ contract: 'TiingoIngestionEstimateResponse', version: 1, data: { estimate } });
  } catch (error) { next(error); }
});

async function syncTiingo(req, res, next, forcedMode = null) {
  try {
    const input = { ...(req.body || {}), ...(forcedMode ? { cacheMode: forcedMode } : {}) };
    const estimate = getTiingoCacheService().estimate(input);
    const result = await getMarketDatasetService().syncTiingoDataset(input);
    res.status(result.dataset ? 201 : 422).json({
      contract: 'TiingoDatasetSyncResponse',
      version: 1,
      data: { estimate, ...result }
    });
  } catch (error) { next(error); }
}

app.post('/api/tiingo/sync', (req, res, next) => syncTiingo(req, res, next));
app.post('/api/tiingo/ingest/cache-first', (req, res, next) => syncTiingo(req, res, next, 'cache-first'));
app.post('/api/tiingo/refresh-tail', (req, res, next) => syncTiingo(req, res, next, 'refresh-tail'));
app.post('/api/tiingo/force-revalidate', (req, res, next) => syncTiingo(req, res, next, 'force-revalidate'));

app.post('/api/tiingo/cache/verify', (req, res, next) => {
  try {
    const verification = getTiingoCacheService().verifyCache(req.body?.symbol || null);
    res.json({ contract: 'TiingoCacheVerificationResponse', version: 1, data: { verification } });
  } catch (error) { next(error); }
});

app.get('/api/tiingo/acquisition-report', (req, res, next) => {
  try {
    const report = getTiingoCacheService().acquisitionReport({ limit: req.query.limit });
    res.json({ contract: 'TiingoAcquisitionReportResponse', version: 1, data: { report } });
  } catch (error) { next(error); }
});

app.post('/api/datasets/preview', async (req, res, next) => {
  try {
    const providerId = String(req.body?.providerId || '');
    const preview = await getMarketDatasetService().previewDataset(providerId, req.body);
    res.json({ contract: 'MarketDatasetPreviewResponse', version: 1, data: { preview } });
  } catch (error) { next(error); }
});

app.post('/api/datasets/import', (req, res, next) => {
  try {
    const dataset = getMarketDatasetService().persistPreview(String(req.body?.previewId || ''), { name: req.body?.name || null });
    res.status(201).json({ contract: 'MarketDatasetResponse', version: 1, data: { dataset } });
  } catch (error) { next(error); }
});

app.get('/api/datasets', (req, res, next) => {
  try {
    const datasets = getMarketDatasetService().listDatasets({
      limit: req.query.limit,
      providerKind: req.query.providerKind || null,
      symbol: req.query.symbol || null,
      timeframe: req.query.timeframe || null
    });
    res.json({ contract: 'MarketDatasetListResponse', version: 1, data: { datasets } });
  } catch (error) { next(error); }
});

app.post('/api/datasets/:id/refresh/preview', async (req, res, next) => {
  try {
    const data = await getMarketDatasetService().previewRefresh(String(req.params.id), req.body);
    res.json({ contract: 'MarketDatasetPreviewResponse', version: 1, data });
  } catch (error) { next(error); }
});

app.post('/api/datasets/:id/refresh', (req, res, next) => {
  try {
    const dataset = getMarketDatasetService().refreshDataset(
      String(req.params.id),
      String(req.body?.previewId || ''),
      { name: req.body?.name || null }
    );
    res.status(201).json({ contract: 'MarketDatasetResponse', version: 1, data: { dataset } });
  } catch (error) { next(error); }
});

app.get('/api/datasets/:id/quality', (req, res, next) => {
  try {
    const quality = getMarketDatasetService().getQualityReport(String(req.params.id), { revisionId: req.query.revisionId || null });
    res.json({ contract: 'MarketDatasetQualityReportResponse', version: 1, data: { quality } });
  } catch (error) { next(error); }
});

app.get('/api/datasets/:id/snapshots', (req, res, next) => {
  try {
    const snapshots = getMarketDatasetService().listSnapshots(String(req.params.id));
    res.json({ contract: 'MarketDatasetSnapshotListResponse', version: 1, data: { snapshots } });
  } catch (error) { next(error); }
});

app.post('/api/datasets/:id/snapshots', (req, res, next) => {
  try {
    const result = getMarketDatasetService().createSnapshot(String(req.params.id));
    res.status(201).json({ contract: 'MarketDatasetSnapshotResponse', version: 1, data: result });
  } catch (error) { next(error); }
});

app.post('/api/datasets/:id/snapshots/:snapshotId/verify', (req, res, next) => {
  try {
    const verification = getMarketDatasetService().verifySnapshot(String(req.params.id), String(req.params.snapshotId));
    res.json({ contract: 'MarketDatasetSnapshotVerificationResponse', version: 1, data: { verification } });
  } catch (error) { next(error); }
});

app.get('/api/datasets/:id', (req, res, next) => {
  try {
    const dataset = getMarketDatasetService().getDataset(String(req.params.id), { includeRevisions: req.query.revisions === 'full' });
    res.json({ contract: 'MarketDatasetResponse', version: 1, data: { dataset } });
  } catch (error) { next(error); }
});

app.get('/api/research-universes', (req, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    res.json({
      contract: 'ResearchUniverseCatalogResponse',
      version: 1,
      data: {
        definitions: getResearchUniverseService().listDefinitions(),
        snapshots: getResearchUniverseService().listSnapshots({ limit }),
        acquisitions: getResearchUniverseService().listAcquisitions({ limit })
      }
    });
  } catch (error) { next(error); }
});

app.get('/api/research-universes/:id', (req, res, next) => {
  try {
    res.json({
      contract: 'ResearchUniverseResponse',
      version: 1,
      data: { universe: getResearchUniverseService().getDefinition(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.post('/api/research-universes/:id/acquisition-plan', async (req, res, next) => {
  try {
    const service = getResearchUniverseService();
    const options = {
      startDate: req.body?.startDate,
      endDate: req.body?.endDate,
      cacheMode: req.body?.cacheMode || 'cache-first',
      includeSupport: req.body?.includeSupport !== false
    };
    const plan = typeof service.createAcquisitionPlan === 'function'
      ? await service.createAcquisitionPlan(String(req.params.id), options)
      : await service.planAcquisition(String(req.params.id), options);
    res.status(201).json({
      contract: 'UniverseAcquisitionPlanResponse',
      version: 1,
      data: { plan }
    });
  } catch (error) { next(error); }
});

app.get('/api/universe-acquisitions/:id', (req, res, next) => {
  try {
    res.json({
      contract: 'UniverseAcquisitionResponse',
      version: 1,
      data: { acquisition: getResearchUniverseService().getAcquisition(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.post('/api/universe-acquisitions/:id/run', async (req, res, next) => {
  try {
    const confirmed = req.body?.confirmed === true;
    const allowNetwork = req.body?.allowNetwork === true;
    const acquisition = await getResearchUniverseService().acquire(String(req.params.id), {
      safetyGate: ({ networkRequired }) => confirmed && (!networkRequired || allowNetwork)
    });
    res.status(acquisition.state === 'completed' ? 201 : 202).json({
      contract: 'UniverseAcquisitionResponse',
      version: 1,
      data: { acquisition }
    });
  } catch (error) { next(error); }
});

app.get('/api/universe-snapshots/:id', (req, res, next) => {
  try {
    res.json({
      contract: 'UniverseSnapshotResponse',
      version: 1,
      data: { snapshot: getResearchUniverseService().getSnapshot(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.post('/api/universe-snapshots/:id/verify', (req, res, next) => {
  try {
    res.json({
      contract: 'UniverseSnapshotVerificationResponse',
      version: 1,
      data: { verification: getResearchUniverseService().verifySnapshot(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.post('/api/experiments/preview', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentPreviewResponse',
      version: 1,
      data: getExperimentService().previewExperiment(req.body)
    });
  } catch (error) { next(error); }
});

app.post('/api/experiments/compare', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentComparisonResponse',
      version: 1,
      data: { comparison: getExperimentService().compareExperiments(req.body?.experimentIds) }
    });
  } catch (error) { next(error); }
});

app.post('/api/experiments', (req, res, next) => {
  try {
    const experiment = getExperimentService().createExperiment(req.body);
    res.status(202).json({
      contract: 'ExperimentResponse',
      version: 1,
      data: { experiment }
    });
  } catch (error) { next(error); }
});

app.get('/api/experiments', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentListResponse',
      version: 1,
      data: { experiments: getExperimentService().listExperiments({ limit: req.query.limit, state: req.query.state || null }) }
    });
  } catch (error) { next(error); }
});

app.post('/api/experiments/:id/cancel', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentResponse',
      version: 1,
      data: { experiment: getExperimentService().cancelExperiment(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.post('/api/experiments/:id/reproduce', (req, res, next) => {
  try {
    res.status(202).json({
      contract: 'ExperimentResponse',
      version: 1,
      data: { experiment: getExperimentService().reproduceExperiment(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.get('/api/experiments/:id/report', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentReportResponse',
      version: 1,
      data: { report: getExperimentService().getExperimentReport(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.get('/api/experiments/:id/status', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentStatusResponse',
      version: 1,
      data: { experiment: getExperimentService().getExperimentStatus(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.get('/api/experiments/:id/evaluations', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentEvaluationPageResponse',
      version: 1,
      data: {
        page: getExperimentService().listEvaluationSummaries(String(req.params.id), {
          page: req.query.page,
          limit: req.query.limit,
          role: req.query.role,
          fold: req.query.fold
        })
      }
    });
  } catch (error) { next(error); }
});

app.post('/api/experiments/:id/evaluations/:evaluationId/reproduce', (req, res, next) => {
  try {
    res.status(201).json({
      contract: 'BacktestRunResponse',
      version: 3,
      data: { run: getExperimentService().reproduceEvaluation(String(req.params.id), String(req.params.evaluationId)) }
    });
  } catch (error) { next(error); }
});

app.get('/api/experiments/:id/evaluations/:evaluationId', (req, res, next) => {
  try {
    res.json({
      contract: 'ExperimentEvaluationResponse',
      version: 1,
      data: { evaluation: getExperimentService().getEvaluation(String(req.params.id), String(req.params.evaluationId)) }
    });
  } catch (error) { next(error); }
});

app.get('/api/experiments/:id', (req, res, next) => {
  try {
    if (req.query.evaluations != null) {
      throw new ServiceError(
        400,
        'EXPERIMENT_EVALUATIONS_MUST_BE_PAGINATED',
        'Child evaluations are available through the paginated /evaluations endpoint'
      );
    }
    res.json({
      contract: 'ExperimentResponse',
      version: 1,
      data: { experiment: getExperimentService().getExperiment(String(req.params.id), { includeResult: true }) }
    });
  } catch (error) { next(error); }
});

app.get('/api/market-data-snapshots/:id', (req, res, next) => {
  try {
    res.json({
      contract: 'MarketDataSnapshotResponse',
      version: 1,
      data: { snapshot: getBacktestService().getMarketDataSnapshot(String(req.params.id)) }
    });
  } catch (error) { next(error); }
});

app.post('/api/market-data-snapshots/:id/verify', (req, res, next) => {
  try {
    const snapshotId = String(req.params.id);
    const dataset = getMarketDatasetService().datasetForSnapshot(snapshotId);
    res.json({
      contract: 'MarketDataSnapshotVerificationResponse',
      version: 1,
      data: { verification: dataset
        ? getMarketDatasetService().verifySnapshot(dataset.id, snapshotId)
        : getBacktestService().verifyMarketDataSnapshot(snapshotId) }
    });
  } catch (error) { next(error); }
});

app.post('/api/portfolio-backtests', (req, res, next) => {
  try {
    const run = getPortfolioBacktestService().runPortfolioBacktest(req.body);
    res.status(201).json({
      contract: 'PortfolioBacktestRunResponse',
      version: 1,
      data: { run }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/portfolio-backtests', (req, res, next) => {
  try {
    const runs = getPortfolioBacktestService().listRuns(req.query.limit == null ? 20 : Number(req.query.limit));
    res.json({
      contract: 'PortfolioBacktestRunListResponse',
      version: 1,
      data: { runs }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/portfolio-backtests/:id/report', (req, res, next) => {
  try {
    const run = getPortfolioBacktestService().getRun(String(req.params.id));
    if (!run.report) {
      throw new ServiceError(
        409,
        'PORTFOLIO_BACKTEST_REPORT_NOT_READY',
        `A report is not available while portfolio run state is ${run.state}`
      );
    }
    res.json({
      contract: 'PortfolioBacktestReportResponse',
      version: 1,
      data: { report: run.report }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/portfolio-backtests/:id/reproduce', (req, res, next) => {
  try {
    const run = getPortfolioBacktestService().reproduceRun(String(req.params.id));
    res.status(201).json({
      contract: 'PortfolioBacktestRunResponse',
      version: 1,
      data: { run }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/portfolio-backtests/:id', (req, res, next) => {
  try {
    res.json({
      contract: 'PortfolioBacktestRunResponse',
      version: 1,
      data: { run: getPortfolioBacktestService().getRun(String(req.params.id)) }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/backtests', (req, res, next) => {
  try {
    const run = getBacktestService().runBacktest(req.body);
    res.status(201).json({
      contract: 'BacktestRunResponse',
      version: 1,
      data: { run }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/backtests', (req, res, next) => {
  try {
    const limit = req.query.limit == null ? 20 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      const error = new HttpError(400, 'Limit must be an integer from 1 to 100');
      error.apiCode = 'INVALID_LIMIT';
      throw error;
    }
    res.json({
      contract: 'BacktestRunListResponse',
      version: 1,
      data: { runs: getBacktestService().listRuns(limit) }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/backtests/:id/report', (req, res, next) => {
  try {
    const run = getBacktestService().getRun(String(req.params.id));
    if (!run.report) {
      const error = new HttpError(409, `A report is not available while run state is ${run.state}`);
      error.apiCode = 'BACKTEST_REPORT_NOT_READY';
      throw error;
    }
    res.json({
      contract: 'ReportResponse',
      version: 1,
      data: { report: run.report }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/backtests/:id/reproduce', (req, res, next) => {
  try {
    const run = getBacktestService().reproduceRun(String(req.params.id));
    res.status(201).json({
      contract: 'BacktestRunResponse',
      version: 2,
      data: { run }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/backtests/:id', (req, res, next) => {
  try {
    res.json({
      contract: 'BacktestRunResponse',
      version: 1,
      data: { run: getBacktestService().getRun(String(req.params.id)) }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    timeMachine: getTimeMachineStatus(),
    dataRows: Number(queryOne('SELECT COUNT(*) AS count FROM price_cache')?.count || 0)
  });
});

let latestSchedulerPromise = null;

async function fetchLatestDataFromTiingo(symbol) {
  if (!TIINGO_API_KEY) return { inserted: 0, rateLimited: false, disabled: true };
  if (isRateLimited && rateLimitResetTime && Date.now() < rateLimitResetTime) {
    return { inserted: 0, rateLimited: true };
  }
  if (isRateLimited && rateLimitResetTime && Date.now() >= rateLimitResetTime) {
    isRateLimited = false;
    rateLimitResetTime = null;
  }

  try {
    const endDate = getTiingoCacheService().lastCompletedSession();
    const startDate = addDays(endDate, -14);
    const ingestion = await marketDataProviderRegistry.ingest('tiingo-eod', {
      symbol,
      timeframe: '1d',
      startDate,
      endDate,
      timezone: 'America/New_York',
      session: 'us-equities-core',
      adjustmentStatus: 'raw',
      cacheMode: 'refresh-tail',
      tailSessions: 5
    });
    if (!ingestion.bars.length) return { inserted: 0, rateLimited: false };

    const inserted = withTransaction(() => {
      let count = 0;
      for (const bar of ingestion.bars) {
        runSQL(`
          INSERT OR REPLACE INTO price_cache (
            symbol, date, timestamp, timeframe,
            open, high, low, close, volume, source, provenance
          ) VALUES (?, ?, ?, '1d', ?, ?, ?, ?, ?, 'tiingo-scheduled', ?)
        `, [
          symbol,
          bar.timestamp.slice(0, 10),
          bar.timestamp,
          bar.open,
          bar.high,
          bar.low,
          bar.close,
          bar.volume,
          JSON.stringify({ ...bar.provenance, retrieval: 'scheduled-cache-refresh' })
        ]);
        count += 1;
      }
      return count;
    });

    if (inserted > 0 && timeMachine.mode === 'live') {
      const currentPrice = getCurrentPrice(symbol);
      if (currentPrice) checkPendingOrders(symbol, currentPrice);
    }
    return { inserted, rateLimited: false };
  } catch (error) {
    if (error.status === 429 || error.apiCode === 'MARKET_DATA_PROVIDER_RATE_LIMITED') {
      isRateLimited = true;
      rateLimitResetTime = Date.now() + SCHEDULE_INTERVAL_MS;
      return { inserted: 0, rateLimited: true };
    }
    console.error(`[Scheduler] ${symbol}:`, error.message);
    return { inserted: 0, rateLimited: false, error: error.message };
  }
}

async function runScheduledUpdate() {
  if (isSchedulerRunning) return latestSchedulerPromise;
  isSchedulerRunning = true;
  latestSchedulerPromise = (async () => {
    const symbols = queryAll('SELECT DISTINCT symbol FROM price_cache ORDER BY symbol')
      .map(row => row.symbol)
      .slice(0, 20);
    let totalInserted = 0;
    let processed = 0;
    for (const symbol of symbols) {
      const result = await fetchLatestDataFromTiingo(symbol);
      totalInserted += result.inserted;
      processed += 1;
      if (result.rateLimited) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return { processed, totalInserted, rateLimited: isRateLimited };
  })();

  try {
    return await latestSchedulerPromise;
  } finally {
    isSchedulerRunning = false;
    latestSchedulerPromise = null;
  }
}

function startScheduler() {
  if (!TIINGO_SCHEDULER_ENABLED) {
    console.log('[Scheduler] Tiingo updates are OFF by default; set TIINGO_SCHEDULER_ENABLED=true to opt in.');
    return;
  }
  if (!TIINGO_API_KEY) {
    console.log('[Scheduler] Disabled because TIINGO_API_KEY is not set; DEMO data remains available.');
    return;
  }
  if (schedulerIntervalId) return;
  schedulerStartupTimeoutId = setTimeout(runScheduledUpdate, 30_000);
  schedulerIntervalId = setInterval(runScheduledUpdate, SCHEDULE_INTERVAL_MS);
  console.log('[Scheduler] Hourly Tiingo updates enabled.');
}

function stopScheduler() {
  if (schedulerStartupTimeoutId) clearTimeout(schedulerStartupTimeoutId);
  if (schedulerIntervalId) clearInterval(schedulerIntervalId);
  schedulerStartupTimeoutId = null;
  schedulerIntervalId = null;
}

function adminAuthorized(req) {
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1];
  const headerToken = req.headers['x-admin-token'];
  return Boolean(ADMIN_TOKEN && (bearer === ADMIN_TOKEN || headerToken === ADMIN_TOKEN));
}

app.post('/api/admin/refresh-data', async (req, res, next) => {
  try {
    if (!ADMIN_TOKEN) throw new HttpError(404, 'Admin refresh is disabled');
    if (!adminAuthorized(req)) throw new HttpError(401, 'Invalid or missing admin token');
    if (!TIINGO_API_KEY) throw new HttpError(503, 'Tiingo refresh is unavailable without TIINGO_API_KEY');

    if (req.body?.symbol) {
      const symbol = normalizeSymbol(req.body.symbol);
      if (!symbol) throw new HttpError(400, 'Invalid ticker symbol');
      const result = await fetchLatestDataFromTiingo(symbol);
      return res.json({ symbol, ...result });
    }
    const result = await runScheduledUpdate();
    res.json({ message: 'Data refresh complete', ...result });
  } catch (error) {
    next(error);
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status || (error.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(error);
  if (error.apiCode) {
    return res.status(status).json({
      error: {
        code: error.apiCode,
        message: error.message || 'Request failed',
        ...(error.details ? { details: error.details } : {})
      }
    });
  }
  res.status(status).json({ error: error.message || 'Internal server error' });
});

async function startServer() {
  await initDB();
  return new Promise((resolve, reject) => {
    server = app.listen(PORT, HOST, () => {
      console.log(`Trading API server running on http://${HOST}:${PORT}`);
      if (!TIINGO_API_KEY) console.warn('TIINGO_API_KEY is not set; using deterministic DEMO market data.');
      if (!ADMIN_TOKEN) console.warn('ADMIN_TOKEN is not set; admin refresh endpoint is disabled.');
      startScheduler();
      resolve(server);
    });
    server.once('error', reject);
  });
}

let isShuttingDown = false;

function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  stopPlayback();
  stopScheduler();
  if (db) saveDB();
  if (server) {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  } else {
    process.exit(0);
  }
}

if (require.main === module) {
  startServer().catch(error => {
    console.error('Failed to initialize server:', error);
    process.exit(1);
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  app,
  attachMarketDataCatalog,
  closeDatabase,
  detachMarketDataCatalog,
  getBacktestService,
  getExperimentService,
  getMarketDatasetService,
  getPortfolioBacktestService,
  getResearchUniverseService,
  getTiingoCacheService,
  initDB,
  startServer
};
