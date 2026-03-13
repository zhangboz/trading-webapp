# Trading Webapp - Paper Trading + Backtesting

**Status:** Building (Phase 4 Complete)
**Owner:** zb
**Developer:** Steve
**Started:** 2026-03-07
**Last Updated:** 2026-03-08

---

## Quick Start

### ⚠️ IMPORTANT: Correct Way to Start Servers

The server runs on **port 3002** (configured in `.env`). Start each manually:

**Terminal 1 - Backend Server:**
```bash
cd server
node index.js
# Runs on http://localhost:3002
```

**Terminal 2 - Frontend Dev Server:**
```bash
cd client
npm run dev
# Runs on http://localhost:3000 (proxies /api to :3002)
```

Then open http://localhost:3000 in your browser.

> **Note:** The root `package.json` has a `dev` script using concurrently, but it may not work correctly. Manual startup is recommended.

### First-Time Setup

```bash
# 1. Configure environment (in project root)
cp .env.example .env

# 2. Edit .env and add your API keys:
# - TIINGO_API_KEY (get free at https://www.tiingo.com) - for historical data
# - FINNHUB_API_KEY (optional, for real-time quotes)
```

- **Frontend:** http://localhost:3000
- **Backend API:** http://localhost:3002

---

## Current State (2026-03-08)

### ✅ Working Features
- **Ticker Selection:** Manual entry works (type ticker, press Enter or click)
- **Price Charts:** Historical data loads from SQLite cache (311+ days for popular stocks)
- **Time Machine:** Live mode displays current date
- **Portfolio:** $10,000 virtual cash, can be reset
- **Bulk Data Download:** 20 years of data for 222 symbols (1.18M records) - ✅ COMPLETE
- **Prefetching:** Fetches data for all watched stocks when Time Machine "Go" is clicked
- **Smart Caching:** Only fetches stocks that aren't already cached (no redundant downloads)
- **Ticker Search Auto-Fetch:** Selecting a stock via Ticker Search fetches data automatically (uses TimeMachine's current display date)
- **Transaction Dates:** Transaction history reflects TimeMachine's display date (not real-world date)
- **Tailscale Access:** Both servers exposed on 0.0.0.0 for remote access

### ⚠️ Known Issues
- **Ticker Search API:** Tiingo rate-limited (429 errors) - use manual entry instead
- **Scheduler:** Stops automatically when rate-limited (1-hour cooldown)
- **Real-time Quotes:** Not available (Finnhub may also be rate-limited)

### 🔧 Recent Fixes (2026-03-08)
1. **Rate Limit Handling:** Scheduler stops immediately on 429, with 1-hour cooldown
2. **Manual Ticker Entry:** Fallback when search fails - type ticker, press Enter
3. **Port Configuration:** Server runs on 3002 (from `.env`), not 3001
4. **Time Machine Data Prefetching:** "Go" button fetches data for all watched stocks from [target_year-1, present]
5. **Tailscale Exposure:** Frontend/backend listen on 0.0.0.0 for remote access
6. **Smart Caching:** Only fetches stocks that aren't already cached (no redundant downloads)
7. **Ticker Search Auto-Fetch:** Selecting a stock fetches data automatically (uses TimeMachine's current date)
8. **Transaction Timestamps:** Transaction history reflects TimeMachine's display date

---

## Project Structure

```
trading-webapp/
├── client/              # React + Vite frontend
│   ├── src/
│   │   ├── components/  # UI components
│   │   ├── hooks/       # Custom hooks (usePriceCache, useTimeMachine, etc.)
│   │   ├── App.jsx      # Main app
│   │   └── App.css      # Styles
│   ├── vite.config.js   # Vite config (proxies /api to :3002, host: 0.0.0.0)
│   └── package.json
├── server/              # Node.js + Express backend
│   ├── index.js         # Main server + API routes (listens on 0.0.0.0:3002)
│   └── package.json
├── data/                # SQLite database (auto-created)
│   └── trading.db
├── scripts/             # Utility scripts
│   └── bulk_download.py  # Bulk download 20 years of data
├── package.json         # Root workspace
├── .env                 # Environment (PORT=3002, API keys)
├── .env.example         # Environment template
└── README.md
```

---

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/portfolio` | Get current portfolio (cash + positions) |
| POST | `/api/portfolio/reset` | Reset to $10,000 |
| GET | `/api/stocks/search?q=QUERY` | Search tickers (may be rate-limited) |
| GET | `/api/stocks/:symbol/history?from=DATE&to=DATE` | Historical prices (from SQLite cache) |
| GET | `/api/stocks/:symbol/quote` | Quote from cache (no live data) |
| POST | `/api/orders` | Place order (market/limit/stop) |
| GET | `/api/orders?status=pending` | List orders |
| DELETE | `/api/orders/:id` | Cancel pending order |
| POST | `/api/orders/calculate-fees` | Preview fees for trade |
| GET | `/api/transactions` | Transaction history |
| **Time Machine** | | |
| GET | `/api/timemachine/status` | Get current mode, time, speed |
| POST | `/api/timemachine/set` | Set mode (live/historical) and datetime |
| POST | `/api/timemachine/speed` | Set playback speed |
| POST | `/api/timemachine/pause` | Pause playback |
| POST | `/api/timemachine/resume` | Resume playback |
| POST | `/api/timemachine/tick` | Advance simulation time by 1 tick |
| GET | `/api/health` | Health check |

---

## Architecture (Phase 4)

The app runs primarily in the browser with minimal backend dependencies:

```
Frontend (Browser)                    Backend (Server)
─────────────────────                 ─────────────────
- All app logic                       - Data provider only
- Portfolio state (SessionStorage)    - /api/stocks/:symbol/history
- TimeMachine playback                - /api/stocks/search (rate-limited)
- Order execution                     - /api/stocks/tickers
- Transaction logs                    - /api/orders/calculate-fees
- Price cache (IndexedDB)
```

**Why this approach:**
- Avoids Tiingo API rate limits by caching data locally
- Faster playback during backtesting (no network calls)
- Simpler architecture for a single-user "toy" app

**Data persistence:**
- **IndexedDB** - Price history (survives browser close)
- **SessionStorage** - Portfolio, orders, transactions (cleared on tab close)

---

## Tiingo API Rate Limits

The free Tiingo API has strict rate limits. When exceeded:
1. Search API returns `{ rateLimited: true }` with a hint
2. Frontend shows manual entry option
3. Scheduler stops for 1 hour

**Workarounds:**
- Use manual ticker entry (type ticker, press Enter)
- Pre-populate SQLite cache via bulk download
- Wait for rate limit to reset (1 hour)

---

## Local Historical Data

The app caches price data in IndexedDB (browser storage). Data is fetched from the backend's SQLite cache.

### How IndexedDB Caching Works

**Q: Does IndexedDB wipe all data and rewrite?**  
**A: No!** IndexedDB uses `bulkPut()` which:
- ✅ Inserts new records
- ✅ Updates existing records (if duplicate date+symbol)
- ✅ Leaves other data untouched
- ❌ Does NOT delete or wipe data

**Smart Caching Behavior:**
1. **Check cache first:** `getPrices()` checks if data is already cached for the requested date range
2. **Only fetch if needed:** If cache exists and covers the date range, returns cached data
3. **Incremental updates:** New stock selections only fetch that stock's data
4. **No redundant downloads:** Pressing "GO" multiple times only fetches stocks that aren't cached

**Example:**
```
1. User selects 2018-01-01, presses GO
   → Fetches AAPL, MSFT, GOOGL data (2017-2026)
   
2. User plays simulation to 2019-08-02
   → No data fetch (using cached data)
   
3. User selects TSLA via Ticker Search at 2019-08-02
   → Fetches ONLY TSLA data (2018-2026)
   → AAPL, MSFT, GOOGL data remains in cache
   
4. User presses GO again for 2018-01-01
   → Checks cache: AAPL, MSFT, GOOGL, TSLA all cached
   → Fetches nothing (all data already in cache)
```

### Pre-populating Cache (COMPLETED)

**Status:** ✅ Complete - 1.18M records, 222 symbols, 20 years each

The backend's SQLite (`data/trading.db`) is pre-populated via bulk download:

```bash
pip install yfinance pandas
python scripts/bulk_download.py --full --years 20
```

This uses yfinance (unofficial but free/unlimited) to download historical data.

**Results:**
- 1.18M+ price records
- 222 tickers from S&P 500 + NASDAQ-100
- 20+ years of history per stock (2006-2026)
- 6 tickers failed to download

---

## Time Machine & Data Prefetching

### How It Works:

1. **Select Stocks:** Add stocks to portfolio or view them
2. **Set Historical Date:** Use Time Machine to set a target date (e.g., 2018-03-01 09:00 AM)
3. **Click "Go":** App prefetches data for ALL watched stocks from [target_year-1, present]
4. **Play/Step:** All UI components update with historical prices:
   - StockInfo shows correct price for that date
   - Portfolio values update based on historical prices
   - Chart updates to show data up to simulation date
   - Limit/stop orders trigger at historical price points

### Example Workflow:

```
1. Buy TSLA, AAPL, WMT
2. View MSFT (don't own, just viewing)
3. Set Time Machine to "2018-03-01 09:00 AM"
4. Click "Go"
   → Fetches 2017-2026 data for TSLA, AAPL, WMT, MSFT
   → App caches ~20 years of data for each stock
   → Progress bar shows loading status
5. Click "Play"
   → Ticker advances day by day
   → All prices update in real-time
   → Portfolio value recalculates
   → Chart shows historical movement
   → Orders trigger at correct price points
```

---

## Phase Status

### Phase 1-3: Foundation + Paper Trading + Backtesting ✅
(See git history for details)

### Phase 4: Frontend Migration (2026-03-08) ✅
- [x] Dexie.js IndexedDB wrapper for price caching
- [x] `usePriceCache` hook - fetch & cache historical data
- [x] `useTimeMachine` hook - all playback logic in frontend
- [x] `usePortfolio` hook - in-memory portfolio with SessionStorage
- [x] `useTransactions` hook - transaction log
- [x] `useOrders` hook - pending limit/stop orders
- [x] TransactionHistory component
- [x] Updated all components to use new hooks
- [x] Manual ticker entry fallback for rate limits
- [x] Time Machine data prefetching for backtesting
- [x] Bulk download 20 years of data (in progress)

### Phase 5: Polish (Next)
- [ ] Professional styling improvements
- [ ] Error handling, loading states
- [ ] Test full backtesting workflow
- [ ] Fix/replace Tiingo search API

---

## Notes

- Data persists in browser IndexedDB across sessions
- Portfolio/orders reset when browser tab closes (by design - it's a "toy")
- Backend is now just a thin data provider
- Server port is 3002 (configured in `.env`), not 3001
- Both frontend and backend exposed on 0.0.0.0 for Tailscale access
- When Time Machine "Go" is clicked, all watched stocks get 20+ years of data cached

---

## Access URLs

| Service | Local | Tailscale |
|---------|-------|-----------|
| Frontend | http://localhost:3000 | http://100.125.157.50:3000 |
| Backend API | http://localhost:3002 | http://100.125.157.50:3002 |

> **Tailscale IP:** `100.125.157.50` - access from another PC on your Tailscale network
