# Trading Webapp Architecture Report

## 1. Architecture
The system uses a classic client-server architecture.
- **Frontend:** React-based single-page application (built with Vite).
- **Backend:** Node.js server using Express.
- **Data Persistence:** SQLite database (via `sql.js`).
- **Design Patterns:**
    - **Time Machine Pattern:** A centralized `timeMachine` state object in the backend handles simulation modes (`live` vs `historical`).
    - **Service/Scheduler:** Background job for hourly data updates via Tiingo API.
    - **In-memory Caching:** `price_cache` table combined with `quoteCache` (in-memory Map) to minimize external API calls.

## 2. Frontend
- **Framework:** React + Vite.
- **Structure:** Managed in `client/` directory. (Standard React component structure).
- **State Management:** React state; communicates with backend via REST API (`/api/*`).
- **Server Communication:** Standard HTTP REST API calls. No WebSocket implemented in the current MVP (server polls/caches data).
- **Client Logic:** Data visualization (via `lightweight-charts`), user interaction for placing trades, and managing portfolio state.

## 3. Backend
- **Framework:** Node.js + Express.
- **Business Logic:** 
    - **Order Execution:** `executeOrder` function manages logic for fee calculation, balance updates, and position management.
    - **Time Machine Logic:** State object and `setInterval` loop handle simulated historical playback.
    - **Fee Simulation:** `calculateFees` simulates commission ($0.01/share, min $1.00), spread (0.05%), and SEC fees (sell-side only).
- **Authentication:** None currently (MVP; portfolio locked to `user_id: 1`).
- **Background Tasks:** `runScheduledUpdate` triggered hourly, which fetches historical data from Tiingo and updates `price_cache`.

## 4. APIs
- **Tiingo (Historical US Data):** Used in `fetchLatestDataFromTiingo` (via scheduled updates). Rate limit: 1000 req/day.
- **Finnhub (Real-time US Quotes):** Used for market orders (via `POST /api/orders`). Rate limit: 60 calls/min.
- **Yahoo Finance (Canada Stocks):** Used in `fetchYahooQuote` (though the implementation seems to prioritize local DB cache).

**Error Handling:** Basic try-catch blocks wrap external API calls; rate limiting (429) triggers logging and pauses the scheduler.

## 5. Database
- **SQLite:** `data/trading.db`.
- **Schema:**
    - `portfolios`: Tracks `cash_balance`.
    - `positions`: Tracks `symbol`, `quantity`, `average_cost`.
    - `orders`: `pending`/`filled`/`cancelled` status; supports market, limit, stop orders.
    - `transactions`: Immutable audit log of all completed trades.
    - `price_cache`: Key-value-like storage for historical daily prices (`symbol`, `date`, `open`, `high`, `low`, `close`, `volume`).
- **Operations:** CRUD operations are managed by `runSQL` and `queryOne`/`queryAll` helpers.
- **Growth Strategy:** SQLite is sufficient for MVP; PostgreSQL suggested for production if data size exceeds file-based limits.

## 6. Data Flow
- **Browser Cache:** Minimal; relies on backend API responses.
- **Triggers:** User interactions (e.g., placing an order, fetching history) directly trigger backend REST endpoints.
- **Latency:** Low (local SQLite queries).
- **Synchronization:** The Time Machine controls playback, essentially overriding real-time data fetching with historical lookups based on `simulationTime`.
- **Cloud vs Local:** API data is cached into `price_cache` (local) to avoid hitting external API limits during frequent UI interactions or backtesting.
