const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const fetch = require('node-fetch');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const initSqlJs = require('sql.js');

const app = express();
const PORT = process.env.PORT || 3002;
const TIINGO_API_KEY = process.env.TIINGO_API_KEY;
const FINNHUB_API_KEY = process.env.FINNHUB_API_KEY;

// Quote cache (in-memory, 5-second TTL)
const quoteCache = new Map();
const QUOTE_CACHE_TTL = 5000;

// ============ Time Machine State ============
const timeMachine = {
  mode: 'live', // 'live' or 'historical'
  currentTime: new Date(),
  isPaused: true,
  speed: { value: 1, unit: 'day' },
  intervalId: null
};

// Tick interval in milliseconds (1 second real-time)
const TICK_INTERVAL = 1000;

// Middleware
app.use(cors());
app.use(express.json());

// Database setup
const dbPath = path.join(__dirname, '..', 'data', 'trading.db');
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

let db;

// Initialize database
async function initDB() {
  const SQL = await initSqlJs();
  
  if (fs.existsSync(dbPath)) {
    const fileBuffer = fs.readFileSync(dbPath);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  // Create tables
  db.run(`
    CREATE TABLE IF NOT EXISTS portfolios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER DEFAULT 1,
      cash_balance REAL NOT NULL DEFAULT 10000,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reset_at DATETIME
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      portfolio_id INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      quantity REAL NOT NULL,
      average_cost REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (portfolio_id) REFERENCES portfolios(id)
    )
  `);

  db.run(`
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
    )
  `);

  db.run(`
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
    )
  `);

  db.run(`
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
      UNIQUE(symbol, date, source)
    )
  `);

  // Schema migrations
  try { db.run(`ALTER TABLE transactions ADD COLUMN sec_fee REAL NOT NULL DEFAULT 0`); } catch (e) {}
  try { db.run(`ALTER TABLE transactions ADD COLUMN total REAL NOT NULL DEFAULT 0`); } catch (e) {}

  // Create indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_price_cache_symbol ON price_cache(symbol)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_price_cache_date ON price_cache(date)`);

  // Initialize default portfolio
  const result = db.exec(`SELECT COUNT(*) as count FROM portfolios WHERE id = 1`);
  const count = result[0]?.values[0]?.[0] || 0;
  if (count === 0) {
    db.run(`INSERT INTO portfolios (id, user_id, cash_balance) VALUES (1, 1, 10000)`);
  }

  saveDB();
  console.log(`Database initialized: ${dbPath}`);
}

function saveDB() {
  const data = db.export();
  const buffer = Buffer.from(data);
  fs.writeFileSync(dbPath, buffer);
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  if (params.length > 0) stmt.bind(params);
  const results = [];
  while (stmt.step()) results.push(stmt.getAsObject());
  stmt.free();
  return results;
}

function queryOne(sql, params = []) {
  return queryAll(sql, params)[0] || null;
}

function runSQL(sql, params = []) {
  db.run(sql, params);
  saveDB();
  return { changes: db.getRowsModified() };
}

// ============ Time Machine Helpers ============
function advanceTime() {
  const { value, unit } = timeMachine.speed;
  const ms = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000
  };
  
  const newTime = new Date(timeMachine.currentTime.getTime() + value * (ms[unit] || ms.day));
  const now = new Date();
  
  // Stop at present - don't go past current date
  if (newTime > now) {
    timeMachine.currentTime = now;
    timeMachine.isPaused = true;
    console.log('Time machine reached present, pausing playback');
  } else {
    timeMachine.currentTime = newTime;
  }
}

function startPlayback() {
  if (timeMachine.intervalId) clearInterval(timeMachine.intervalId);
  
  timeMachine.intervalId = setInterval(() => {
    if (!timeMachine.isPaused && timeMachine.mode === 'historical') {
      advanceTime();
      // Check pending orders at new time
      checkAllPendingOrders();
    }
  }, TICK_INTERVAL);
}

function stopPlayback() {
  if (timeMachine.intervalId) {
    clearInterval(timeMachine.intervalId);
    timeMachine.intervalId = null;
  }
}

function getSimulationDate() {
  if (timeMachine.mode === 'live') {
    return new Date();
  }
  return timeMachine.currentTime;
}

function getSimulationDateString() {
  return getSimulationDate().toISOString().split('T')[0];
}

// ============ Fee Calculation ============
function calculateFees(quantity, price, side) {
  const commission = Math.max(quantity * 0.01, 1.00);
  const spreadCost = quantity * price * 0.0005;
  const secFee = side === 'sell' ? quantity * price * 0.0000278 : 0;
  const totalFees = commission + spreadCost + secFee;
  
  return {
    commission: parseFloat(commission.toFixed(2)),
    spreadCost: parseFloat(spreadCost.toFixed(2)),
    secFee: parseFloat(secFee.toFixed(4)),
    totalFees: parseFloat(totalFees.toFixed(2))
  };
}

// ============ Order Execution ============
function executeOrder(order, currentPrice) {
  const price = currentPrice || order.price;
  const tradeValue = order.quantity * price;
  const fees = calculateFees(order.quantity, price, order.side);
  const totalCost = order.side === 'buy' 
    ? tradeValue + fees.totalFees 
    : tradeValue - fees.totalFees;

  const portfolio = queryOne('SELECT * FROM portfolios WHERE id = 1');
  
  if (order.side === 'buy') {
    if (portfolio.cash_balance < totalCost) {
      return { success: false, error: 'Insufficient cash' };
    }
    
    runSQL('UPDATE portfolios SET cash_balance = cash_balance - ? WHERE id = 1', [totalCost]);
    
    const existingPosition = queryOne(
      'SELECT * FROM positions WHERE portfolio_id = 1 AND symbol = ?',
      [order.symbol]
    );
    
    if (existingPosition) {
      const newQuantity = existingPosition.quantity + order.quantity;
      const newAvgCost = ((existingPosition.quantity * existingPosition.average_cost) + tradeValue) / newQuantity;
      runSQL('UPDATE positions SET quantity = ?, average_cost = ? WHERE id = ?', [newQuantity, newAvgCost, existingPosition.id]);
    } else {
      runSQL('INSERT INTO positions (portfolio_id, symbol, quantity, average_cost) VALUES (1, ?, ?, ?)', [order.symbol, order.quantity, price]);
    }
  } else {
    const position = queryOne('SELECT * FROM positions WHERE portfolio_id = 1 AND symbol = ?', [order.symbol]);
    
    if (!position || position.quantity < order.quantity) {
      return { success: false, error: 'Insufficient shares' };
    }
    
    runSQL('UPDATE portfolios SET cash_balance = cash_balance + ? WHERE id = 1', [totalCost]);
    
    const newQuantity = position.quantity - order.quantity;
    if (newQuantity <= 0) {
      runSQL('DELETE FROM positions WHERE id = ?', [position.id]);
    } else {
      runSQL('UPDATE positions SET quantity = ? WHERE id = ?', [newQuantity, position.id]);
    }
  }
  
  runSQL(`
    INSERT INTO transactions (portfolio_id, symbol, side, quantity, price, fee, spread_cost, sec_fee, total)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [order.symbol, order.side, order.quantity, price, fees.commission, fees.spreadCost, fees.secFee, totalCost]);
  
  runSQL("UPDATE orders SET status = 'filled', filled_at = datetime('now') WHERE id = ?", [order.id]);
  
  return { 
    success: true, 
    transaction: { symbol: order.symbol, side: order.side, quantity: order.quantity, price, fees, total: totalCost }
  };
}

function checkPendingOrders(symbol, currentPrice) {
  const pendingOrders = queryAll("SELECT * FROM orders WHERE symbol = ? AND status = 'pending'", [symbol]);
  
  for (const order of pendingOrders) {
    let shouldExecute = false;
    
    if (order.type === 'limit') {
      if (order.side === 'buy' && currentPrice <= order.price) shouldExecute = true;
      else if (order.side === 'sell' && currentPrice >= order.price) shouldExecute = true;
    } else if (order.type === 'stop') {
      if (order.side === 'sell' && currentPrice <= order.price) shouldExecute = true;
    }
    
    if (shouldExecute) executeOrder(order, currentPrice);
  }
}

function checkAllPendingOrders() {
  const pendingOrders = queryAll("SELECT DISTINCT symbol FROM orders WHERE status = 'pending'");
  for (const row of pendingOrders) {
    const price = getHistoricalPrice(row.symbol);
    if (price) checkPendingOrders(row.symbol, price);
  }
}

// ============ Price Helpers ============
function getHistoricalPrice(symbol) {
  const simDate = getSimulationDateString();
  const cached = queryOne(`
    SELECT close FROM price_cache 
    WHERE symbol = ? AND date <= ? 
    ORDER BY date DESC LIMIT 1
  `, [symbol, simDate]);
  return cached?.close || null;
}

// ============ Yahoo Finance (Canada Stocks) ============
async function fetchYahooQuote(symbol) {
  try {
    // Yahoo Finance API for Canadian stocks (append .TO for TSX)
    const yahooSymbol = symbol.endsWith('.TO') || symbol.endsWith('.TSXV') ? symbol : `${symbol}.TO`;
    const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${yahooSymbol}?interval=1d&range=1d`);
    
    if (!response.ok) return null;
    
    const data = await response.json();
    const result = data.chart?.result?.[0];
    if (!result) return null;
    
    const meta = result.meta;
    const quote = result.indicators?.quote?.[0];
    const lastIdx = quote.close?.length - 1;
    
    return {
      symbol: symbol,
      price: meta.regularMarketPrice || quote.close?.[lastIdx],
      high: quote.high?.[lastIdx],
      low: quote.low?.[lastIdx],
      open: quote.open?.[lastIdx],
      prevClose: meta.previousClose,
      source: 'yahoo'
    };
  } catch (err) {
    console.error('Yahoo Finance error:', err.message);
    return null;
  }
}

// ============ API Routes ============

// GET /api/portfolio
app.get('/api/portfolio', (req, res) => {
  try {
    const portfolio = queryOne('SELECT * FROM portfolios WHERE id = 1');
    const positions = queryAll('SELECT * FROM positions WHERE portfolio_id = 1');
    res.json({ cash_balance: portfolio.cash_balance, positions, created_at: portfolio.created_at, reset_at: portfolio.reset_at });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/portfolio/reset
app.post('/api/portfolio/reset', (req, res) => {
  try {
    runSQL('DELETE FROM positions WHERE portfolio_id = 1');
    runSQL('DELETE FROM orders WHERE portfolio_id = 1');
    runSQL('DELETE FROM transactions WHERE portfolio_id = 1');
    runSQL("UPDATE portfolios SET cash_balance = 10000, reset_at = datetime('now') WHERE id = 1");
    res.json({ message: 'Portfolio reset to $10,000', cash_balance: 10000, positions: [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============ Time Machine API ============

// GET /api/timemachine/status
app.get('/api/timemachine/status', (req, res) => {
  res.json({
    mode: timeMachine.mode,
    currentTime: timeMachine.mode === 'live' ? new Date().toISOString() : timeMachine.currentTime.toISOString(),
    isPaused: timeMachine.isPaused,
    speed: timeMachine.speed
  });
});

// POST /api/timemachine/set
app.post('/api/timemachine/set', (req, res) => {
  const { mode, datetime } = req.body;
  
  if (mode === 'live') {
    timeMachine.mode = 'live';
    timeMachine.isPaused = true;
    stopPlayback();
  } else if (mode === 'historical' && datetime) {
    timeMachine.mode = 'historical';
    timeMachine.currentTime = new Date(datetime);
    timeMachine.isPaused = true;
  } else {
    return res.status(400).json({ error: 'Invalid parameters' });
  }
  
  res.json({ 
    mode: timeMachine.mode, 
    currentTime: timeMachine.currentTime.toISOString(),
    isPaused: timeMachine.isPaused 
  });
});

// POST /api/timemachine/speed
app.post('/api/timemachine/speed', (req, res) => {
  const { value, unit } = req.body;
  
  if (!value || value < 1) return res.status(400).json({ error: 'Invalid speed value' });
  if (!['second', 'minute', 'hour', 'day', 'week', 'month'].includes(unit)) {
    return res.status(400).json({ error: 'Invalid speed unit' });
  }
  
  timeMachine.speed = { value: parseInt(value), unit };
  res.json({ speed: timeMachine.speed });
});

// POST /api/timemachine/pause
app.post('/api/timemachine/pause', (req, res) => {
  timeMachine.isPaused = true;
  res.json({ isPaused: true });
});

// POST /api/timemachine/resume
app.post('/api/timemachine/resume', (req, res) => {
  if (timeMachine.mode === 'historical') {
    timeMachine.isPaused = false;
    startPlayback();
  }
  res.json({ isPaused: timeMachine.isPaused });
});

// POST /api/timemachine/tick - Manual tick for testing
app.post('/api/timemachine/tick', (req, res) => {
  if (timeMachine.mode === 'historical') {
    advanceTime();
    checkAllPendingOrders();
  }
  res.json({ currentTime: timeMachine.currentTime.toISOString() });
});

// ============ Stock API ============

// GET /api/stocks/search
app.get('/api/stocks/search', async (req, res) => {
  const { q } = req.query;
  if (!q || q.length < 1) return res.json({ results: [] });

  try {
    const response = await fetch(
      `https://api.tiingo.com/tiingo/utilities/search?query=${encodeURIComponent(q)}&limit=15`,
      { headers: { 'Authorization': `Token ${TIINGO_API_KEY}` } }
    );

    if (!response.ok) {
      if (response.status === 429) {
        // Rate limited - return empty results with a hint
        return res.json({ 
          results: [], 
          rateLimited: true,
          hint: 'API rate limited. Try again in a few minutes, or enter ticker directly (e.g., AAPL, MSFT).'
        });
      }
      throw new Error(`Tiingo API error: ${response.status}`);
    }

    const data = await response.json();
    const results = data.map(item => ({
      symbol: item.ticker,
      name: item.name,
      exchange: item.exchangeCode
    }));

    res.json({ results });
  } catch (err) {
    console.error('Ticker search error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stocks/:symbol/history - DB ONLY (no cloud API calls)
app.get('/api/stocks/:symbol/history', (req, res) => {
  const { symbol } = req.params;
  const { from, to } = req.query;

  try {
    // Always use query params or today - fetch full range regardless of simulation mode
    // Client will truncate display based on simulation time
    const endDate = to || new Date().toISOString().split('T')[0];
    const startDate = from || new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Query DB only - deduplicate by date using GROUP BY
    // Prefer yfinance-bulk over tiingo over other sources
    const cached = queryAll(`
      SELECT 
        date,
        MAX(open) as open,
        MAX(high) as high,
        MAX(low) as low,
        MAX(close) as close,
        MAX(volume) as volume
      FROM price_cache 
      WHERE symbol = ? AND date >= ? AND date <= ?
      GROUP BY date
      ORDER BY date ASC
    `, [symbol.toUpperCase(), startDate, endDate]);

    if (cached.length === 0) {
      return res.status(404).json({ 
        error: `No data cached for ${symbol}. Run bulk_download.py or wait for scheduled update.`,
        hint: 'Data is fetched hourly by the server scheduler.'
      });
    }

    res.json({
      symbol: symbol.toUpperCase(),
      data: cached.map(row => ({
        date: row.date.split('T')[0],
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.volume
      })),
      source: 'db',
      cachedDays: cached.length,
      dateRange: {
        start: cached[0].date.split('T')[0],
        end: cached[cached.length - 1].date.split('T')[0]
      },
      truncated: timeMachine.mode === 'historical'
    });
  } catch (err) {
    console.error('History fetch error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stocks/:symbol/quote - DB ONLY (no cloud API calls)
app.get('/api/stocks/:symbol/quote', (req, res) => {
  const { symbol } = req.params;
  const symbolUpper = symbol.toUpperCase();
  
  // Determine which date to query
  const queryDate = timeMachine.mode === 'historical' 
    ? getSimulationDateString() 
    : new Date().toISOString().split('T')[0];
  
  // Always query DB - no cloud API calls from request handlers
  const cached = queryOne(`
    SELECT * FROM price_cache 
    WHERE symbol = ? AND date <= ? 
    ORDER BY date DESC LIMIT 1
  `, [symbolUpper, queryDate]);
  
  if (cached) {
    return res.json({
      symbol: symbolUpper,
      price: cached.close,
      high: cached.high,
      low: cached.low,
      open: cached.open,
      date: cached.date.split('T')[0],
      timestamp: timeMachine.mode === 'historical' 
        ? timeMachine.currentTime.toISOString() 
        : new Date().toISOString(),
      source: timeMachine.mode === 'historical' ? 'historical' : 'db',
      mode: timeMachine.mode
    });
  }
  
  res.status(404).json({ 
    error: `No data cached for ${symbolUpper}`,
    hint: 'Run bulk_download.py or wait for scheduled update.'
  });
});

// ============ Orders API ============

// GET /api/orders
app.get('/api/orders', (req, res) => {
  try {
    const { status } = req.query;
    let sql = 'SELECT * FROM orders WHERE portfolio_id = 1';
    const params = [];
    if (status) { sql += ' AND status = ?'; params.push(status); }
    sql += ' ORDER BY created_at DESC';
    res.json({ orders: queryAll(sql, params) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/orders
app.post('/api/orders', async (req, res) => {
  try {
    const { symbol, side, type, quantity, price } = req.body;
    
    if (!symbol || !side || !type || !quantity) {
      return res.status(400).json({ error: 'Missing required fields: symbol, side, type, quantity' });
    }
    if (!['buy', 'sell'].includes(side)) return res.status(400).json({ error: 'Side must be "buy" or "sell"' });
    if (!['market', 'limit', 'stop'].includes(type)) return res.status(400).json({ error: 'Type must be "market", "limit", or "stop"' });
    if (quantity <= 0) return res.status(400).json({ error: 'Quantity must be positive' });
    if ((type === 'limit' || type === 'stop') && (!price || price <= 0)) {
      return res.status(400).json({ error: 'Price required for limit/stop orders' });
    }
    
    const symbolUpper = symbol.toUpperCase();
    
    if (type === 'market') {
      // Get current price based on mode
      let currentPrice = null;
      
      if (timeMachine.mode === 'historical') {
        currentPrice = getHistoricalPrice(symbolUpper);
      } else {
        const cached = quoteCache.get(symbolUpper);
        if (cached) {
          currentPrice = cached.data.price;
        } else if (FINNHUB_API_KEY) {
          try {
            const response = await fetch(`https://finnhub.io/api/v1/quote?symbol=${symbolUpper}&token=${FINNHUB_API_KEY}`);
            if (response.ok) {
              const data = await response.json();
              if (data.c) currentPrice = data.c;
            }
          } catch (err) { console.error('Finnhub fetch error:', err.message); }
        }
        
        if (!currentPrice) {
          const latest = queryOne(`SELECT close FROM price_cache WHERE symbol = ? ORDER BY date DESC LIMIT 1`, [symbolUpper]);
          if (latest) currentPrice = latest.close;
        }
      }
      
      if (!currentPrice) return res.status(400).json({ error: 'Cannot get current price for market order' });
      
      runSQL(`INSERT INTO orders (portfolio_id, symbol, side, type, quantity, price, status) VALUES (1, ?, ?, ?, ?, ?, 'filled')`, [symbolUpper, side, type, quantity, currentPrice]);
      const orderId = db.exec('SELECT last_insert_rowid()')[0].values[0][0];
      
      const order = { id: orderId, symbol: symbolUpper, side, type, quantity, price: currentPrice };
      const execution = executeOrder(order, currentPrice);
      
      if (!execution.success) {
        runSQL("UPDATE orders SET status = 'cancelled' WHERE id = ?", [orderId]);
        return res.status(400).json({ error: execution.error });
      }
      
      res.json({ success: true, order: { id: orderId, symbol: symbolUpper, side, type, quantity, price: currentPrice, status: 'filled' }, transaction: execution.transaction });
    } else {
      // Limit or Stop order
      runSQL(`INSERT INTO orders (portfolio_id, symbol, side, type, quantity, price, status) VALUES (1, ?, ?, ?, ?, ?, 'pending')`, [symbolUpper, side, type, quantity, price]);
      const orderId = db.exec('SELECT last_insert_rowid()')[0].values[0][0];
      res.json({ success: true, order: { id: orderId, symbol: symbolUpper, side, type, quantity, price, status: 'pending' } });
    }
  } catch (err) {
    console.error('Order error:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/orders/:id
app.delete('/api/orders/:id', (req, res) => {
  try {
    const { id } = req.params;
    const order = queryOne('SELECT * FROM orders WHERE id = ? AND portfolio_id = 1', [id]);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status !== 'pending') return res.status(400).json({ error: 'Can only cancel pending orders' });
    runSQL("UPDATE orders SET status = 'cancelled' WHERE id = ?", [id]);
    res.json({ success: true, message: 'Order cancelled' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/transactions
app.get('/api/transactions', (req, res) => {
  try {
    res.json({ transactions: queryAll('SELECT * FROM transactions WHERE portfolio_id = 1 ORDER BY timestamp DESC LIMIT 50') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/orders/calculate-fees
app.post('/api/orders/calculate-fees', (req, res) => {
  try {
    const { quantity, price, side } = req.body;
    if (!quantity || !price || !side) return res.status(400).json({ error: 'Missing required fields: quantity, price, side' });
    const fees = calculateFees(quantity, price, side);
    const tradeValue = quantity * price;
    const total = side === 'buy' ? tradeValue + fees.totalFees : tradeValue - fees.totalFees;
    res.json({ tradeValue: parseFloat(tradeValue.toFixed(2)), fees, total: parseFloat(total.toFixed(2)) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ============ Scheduled Data Updates ============
// Fetch fresh data from Tiingo and update DB (runs hourly)

// Track rate limit state
let isRateLimited = false;
let rateLimitResetTime = null;

async function fetchLatestDataFromTiingo(symbol) {
  if (!TIINGO_API_KEY) {
    console.log(`[Scheduler] No TIINGO_API_KEY, skipping ${symbol}`);
    return { inserted: 0, rateLimited: false };
  }
  
  // Check if we're in a rate limit cooldown
  if (isRateLimited && rateLimitResetTime && Date.now() < rateLimitResetTime) {
    return { inserted: 0, rateLimited: true };
  }
  
  // Reset rate limit flag if cooldown expired
  if (isRateLimited && rateLimitResetTime && Date.now() >= rateLimitResetTime) {
    isRateLimited = false;
    rateLimitResetTime = null;
    console.log('[Scheduler] Rate limit cooldown expired, resuming...');
  }
  
  try {
    // Get last 7 days to ensure we have latest
    const endDate = new Date().toISOString().split('T')[0];
    const startDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    
    const response = await fetch(
      `https://api.tiingo.com/tiingo/daily/${symbol}/prices?startDate=${startDate}&endDate=${endDate}`,
      { headers: { 'Authorization': `Token ${TIINGO_API_KEY}` } }
    );
    
    if (!response.ok) {
      if (response.status === 429) {
        console.log(`[Scheduler] Rate limited for ${symbol}, pausing scheduler for 1 hour`);
        isRateLimited = true;
        rateLimitResetTime = Date.now() + 60 * 60 * 1000; // 1 hour cooldown
        return { inserted: 0, rateLimited: true };
      }
      console.log(`[Scheduler] No data for ${symbol}: ${response.status}`);
      return { inserted: 0, rateLimited: false };
    }
    
    const data = await response.json();
    let inserted = 0;
    
    for (const item of data) {
      runSQL(`
        INSERT OR REPLACE INTO price_cache (symbol, date, open, high, low, close, volume, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'tiingo-scheduled')
      `, [symbol.toUpperCase(), item.date, item.open, item.high, item.low, item.close, item.volume]);
      inserted++;
    }
    
    return { inserted, rateLimited: false };
  } catch (err) {
    console.error(`[Scheduler] Error fetching ${symbol}:`, err.message);
    return { inserted: 0, rateLimited: false };
  }
}

async function runScheduledUpdate() {
  // Don't start if we're rate limited
  if (isRateLimited) {
    console.log('[Scheduler] Skipping update - rate limited');
    return;
  }
  
  console.log('[Scheduler] Starting scheduled data update...');
  
  // Get all unique symbols from cache, ordered by last update time
  const symbols = queryAll(`
    SELECT DISTINCT symbol FROM price_cache 
    ORDER BY symbol
  `);
  const symbolList = symbols.map(s => s.symbol);
  
  // Limit to 20 symbols per run to avoid rate limits
  const MAX_SYMBOLS_PER_RUN = 20;
  const symbolsToUpdate = symbolList.slice(0, MAX_SYMBOLS_PER_RUN);
  
  console.log(`[Scheduler] Updating ${symbolsToUpdate.length}/${symbolList.length} symbols...`);
  
  let totalInserted = 0;
  
  for (const symbol of symbolsToUpdate) {
    const result = await fetchLatestDataFromTiingo(symbol);
    totalInserted += result.inserted;
    
    // Stop immediately if rate limited
    if (result.rateLimited) {
      console.log(`[Scheduler] Stopping due to rate limit after ${totalInserted} records`);
      return;
    }
    
    // Longer delay between requests (1 second) to avoid rate limiting
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  
  console.log(`[Scheduler] Update complete: ${totalInserted} records inserted`);
}

// Schedule: Run every hour
const SCHEDULE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
let schedulerIntervalId = null;

function startScheduler() {
  if (schedulerIntervalId) return;
  
  console.log('[Scheduler] Starting hourly data updates...');
  
  // Run immediately on startup (after 30 second delay)
  setTimeout(runScheduledUpdate, 30000);
  
  // Then run every hour
  schedulerIntervalId = setInterval(runScheduledUpdate, SCHEDULE_INTERVAL_MS);
}

function stopScheduler() {
  if (schedulerIntervalId) {
    clearInterval(schedulerIntervalId);
    schedulerIntervalId = null;
  }
}

// Manual trigger endpoint (for testing)
app.post('/api/admin/refresh-data', async (req, res) => {
  if (req.body?.symbol) {
    const inserted = await fetchLatestDataFromTiingo(req.body.symbol);
    return res.json({ symbol: req.body.symbol, inserted });
  }
  
  // Full refresh
  runScheduledUpdate();
  res.json({ message: 'Scheduled update triggered' });
});

// Start server
initDB().then(() => {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Trading API server running on http://0.0.0.0:${PORT}`);
    console.log(`Database: ${dbPath}`);
    if (!TIINGO_API_KEY) console.warn('WARNING: TIINGO_API_KEY not set.');
    if (!FINNHUB_API_KEY) console.warn('WARNING: FINNHUB_API_KEY not set.');
    
    // Start scheduled data updates
    startScheduler();
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});

process.on('SIGINT', () => {
  stopPlayback();
  stopScheduler();
  if (db) saveDB();
  process.exit();
});
