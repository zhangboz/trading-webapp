import { useState, useEffect, useMemo, useCallback } from 'react'
import './App.css'
import TickerSearch from './components/TickerSearch'
import StockInfo from './components/StockInfo'
import Portfolio from './components/Portfolio'
import StockChart from './components/StockChart'
import TradeModal from './components/TradeModal'
import OrdersPanel from './components/OrdersPanel'
import TimeMachine from './components/TimeMachine'
import TransactionHistory from './components/TransactionHistory'

import { usePriceCache } from './hooks/usePriceCache'
import { useTimeMachine } from './hooks/useTimeMachine'
import { usePortfolio } from './hooks/usePortfolio'
import { useTransactions } from './hooks/useTransactions'
import { useOrders } from './hooks/useOrders'
import { postOrder } from './services/api'

const TODAY = new Date().toISOString().split('T')[0]

function App() {
  // ========== STATE ==========
  const [selectedStock, setSelectedStock] = useState(null)
  const [stockHistory, setStockHistory] = useState(null)
  const [quote, setQuote] = useState(null)
  const [chartPeriod, setChartPeriod] = useState(365)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [showTradeModal, setShowTradeModal] = useState(false)
  const [showTransactions, setShowTransactions] = useState(false)
  const [allPrices, setAllPrices] = useState({})
  const [fetchedSymbols, setFetchedSymbols] = useState(new Set())
  const [reloadKey, setReloadKey] = useState(0)

  // ========== CUSTOM HOOKS ==========
  const priceCache = usePriceCache()
  const portfolio = usePortfolio()
  const transactions = useTransactions()
  const orders = useOrders()

  // Get symbols we're tracking
  const watchedSymbols = useMemo(() => {
    const symbols = new Set(portfolio.positionsArray.map(p => p.symbol))
    if (selectedStock) symbols.add(selectedStock.symbol)
    return Array.from(symbols)
  }, [portfolio.positionsArray, selectedStock])

  // TimeMachine hook
  const timemachine = useTimeMachine({
    watchedSymbols,
    endDate: TODAY,
    onTick: (currentTime) => {
      if (stockHistory?.data && selectedStock) {
        const date = new Date(currentTime).toISOString().split('T')[0]
        const pricePoint = stockHistory.data.find(d => d.date === date) ||
                           stockHistory.data.filter(d => d.date <= date).pop()
        if (pricePoint) {
          setQuote({
            symbol: selectedStock.symbol,
            price: pricePoint.close,
            high: pricePoint.high,
            low: pricePoint.low,
            open: pricePoint.open,
            date: pricePoint.date,
            source: 'historical'
          })
        }
      }
    },
    onPriceUpdate: (symbol, price) => {
      setAllPrices(prev => ({
        ...prev,
        [symbol]: price.close
      }))
    },
    onGoToDate: async (dateString) => {
      if (watchedSymbols.length === 0) return
      
      const targetYear = new Date(dateString).getFullYear()
      
      console.log(`[App] Prefetching ${watchedSymbols.length} symbols from ${targetYear-1} to ${TODAY}`)
      
      try {
        await priceCache.prefetchForBacktesting(watchedSymbols, dateString)
        setFetchedSymbols(new Set(watchedSymbols))
        setReloadKey(prev => prev + 1)
      } catch (err) {
        console.error('[App] Prefetch failed:', err)
        setError(`Failed to load historical data: ${err.message}`)
      }
    }
  })

  // ========== DATA LOADING ==========
  
  // Load stock data when selected stock changes or reload key changes
  useEffect(() => {
    if (!selectedStock) return
    
    setLoading(true)
    setError(null)
    
    // Use a wide date range for prefetched stocks
    const startDate = fetchedSymbols.has(selectedStock.symbol)
      ? '2016-01-01'  // If prefetched, use a wide range
      : new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
    
    const fetchStockData = async () => {
      try {
        const result = await priceCache.getPrices(selectedStock.symbol, startDate, TODAY)
        setStockHistory({ data: result.data, dateRange: result.dateRange })

        if (result.data && result.data.length > 0) {
          const pricePoint = result.data[result.data.length - 1]
          setQuote({
            symbol: selectedStock.symbol,
            price: pricePoint.close,
            high: pricePoint.high,
            low: pricePoint.low,
            open: pricePoint.open,
            date: pricePoint.date,
            source: result.source
          })
        }
      } catch (err) {
        setError(err.message)
      } finally {
        setLoading(false)
      }
    }
    
    fetchStockData()
  }, [selectedStock?.symbol, reloadKey, fetchedSymbols])

  // Update quote when time advances in historical mode
  useEffect(() => {
    if (!selectedStock || !stockHistory?.data) return
    if (timemachine.mode === 'live') return
    
    const date = new Date(timemachine.currentTime).toISOString().split('T')[0]
    const pricePoint = stockHistory.data.find(d => d.date === date) ||
                       stockHistory.data.filter(d => d.date <= date).pop()
    
    if (pricePoint) {
      setQuote(prev => ({
        ...prev,
        symbol: selectedStock.symbol,
        price: pricePoint.close,
        high: pricePoint.high,
        low: pricePoint.low,
        open: pricePoint.open,
        date: pricePoint.date,
        source: 'historical'
      }))
    }
  }, [timemachine.currentTime, timemachine.mode])

  // ========== HANDLERS ==========

  const handleSelectStock = useCallback(async (stock) => {
    setQuote(null)
    setError(null)
    
    // If TimeMachine is in historical mode, fetch data for this newly selected stock
    if (timemachine.mode === 'historical' && timemachine.currentTime) {
      try {
        console.log(`[App] Fetching newly selected stock ${stock.symbol} for TimeMachine date ${timemachine.currentTime}`)
        await priceCache.fetchForSelection(stock.symbol, timemachine.currentTime)
        // Mark this symbol as fetched with wide range BEFORE setting selectedStock
        // so the useEffect uses correct date range on first run
        setFetchedSymbols(prev => new Set([...prev, stock.symbol]))
        setReloadKey(prev => prev + 1)
      } catch (err) {
        console.error(`[App] Failed to fetch ${stock.symbol}:`, err)
        setError(`Failed to load ${stock.symbol}: ${err.message}`)
        return // Don't select the stock if fetch failed
      }
    }
    
    // Set selected stock AFTER fetching (if in historical mode) so useEffect has correct state
    setSelectedStock(stock)
  }, [timemachine.mode, timemachine.currentTime, priceCache])

  const handlePeriodChange = useCallback((days) => {
    setChartPeriod(days)
  }, [])

  const handleTrade = useCallback(async (tradeDetails) => {
    const { symbol, side, quantity, price, fee } = tradeDetails

    if (side === 'buy' && !portfolio.canAfford(quantity, price, fee)) {
      return { error: 'Insufficient funds' }
    }

    if (side === 'sell') {
      const sharesOwned = portfolio.getSharesOwned(symbol)
      if (sharesOwned < quantity) {
        return { error: `Only have ${sharesOwned} shares` }
      }
    }

    // Use TimeMachine's current time for transaction timestamp
    const timestamp = timemachine.currentTime
    const result = portfolio.executeTrade(symbol, side, quantity, price, fee, timestamp)

    if (result.success && result.transaction) {
      transactions.addTransaction(result.transaction)
      
      // Sync with server (non-blocking, graceful failure)
      try {
        await postOrder({
          symbol,
          side,
          type: 'market',
          quantity,
          price
        })
        console.log('[App] Trade synced to server')
      } catch (error) {
        console.warn('[App] Failed to sync trade to server:', error.message)
        // Don't block UI - local state is already updated
      }
    }

    return result
  }, [portfolio, transactions, timemachine.currentTime])

  const handleResetPortfolio = useCallback(() => {
    portfolio.reset()
    transactions.clear()
  }, [portfolio, transactions])

  // Filter displayed history
  const displayHistory = useMemo(() => {
    if (!stockHistory?.data) return null

    let data = stockHistory.data

    if (timemachine.mode === 'historical' && timemachine.currentTime) {
      const simDate = new Date(timemachine.currentTime).toISOString().split('T')[0]
      data = data.filter(d => d.date <= simDate)
    }

    const now = timemachine.mode === 'historical' && timemachine.currentTime
      ? new Date(timemachine.currentTime)
      : new Date()
    const cutoff = new Date(now - chartPeriod * 24 * 60 * 60 * 1000).toISOString().split('T')[0]

    return {
      ...stockHistory,
      data: data.filter(d => d.date >= cutoff)
    }
  }, [stockHistory, chartPeriod, timemachine.mode, timemachine.currentTime])

  // Calculate portfolio value
  const portfolioValue = useMemo(() => {
    const prices = { ...allPrices }
    if (selectedStock && quote) {
      prices[selectedStock.symbol] = quote.price
    }
    portfolio.positionsArray.forEach(pos => {
      if (!prices[pos.symbol]) {
        prices[pos.symbol] = pos.averageCost
      }
    })
    return portfolio.calculateTotalValue(prices)
  }, [portfolio, allPrices, selectedStock, quote])

  return (
    <div className="app">
      <header className="header">
        <h1>📈 Paper Trading</h1>
        <span className="subtitle">$10,000 Virtual Cash</span>
        {timemachine.mode === 'historical' && (
          <span className="historical-badge">📜 Backtesting Mode</span>
        )}
      </header>

      <div className="main-layout">
        <aside className="sidebar-left">
          <TickerSearch onSelectStock={handleSelectStock} />
          <OrdersPanel 
            portfolio={portfolio}
            onTrade={handleTrade}
            currentPrices={allPrices}
            timemachineTime={timemachine.currentTime}
          />
        </aside>

        <main className="main-content">
          <TimeMachine 
            mode={timemachine.mode}
            currentTime={timemachine.currentTime}
            speed={timemachine.speed}
            speedUnit={timemachine.speedUnit}
            isPlaying={timemachine.isPlaying}
            onPlay={timemachine.play}
            onPause={timemachine.pause}
            onStep={timemachine.step}
            onSetSpeed={timemachine.setSpeed}
            onSetTime={timemachine.setTime}
            onSetMode={timemachine.setMode}
            onGoToDate={timemachine.goToDate}
            prefetchProgress={priceCache.prefetchProgress}
          />
          
          {error && <div className="error-banner">{error}</div>}
          
          {selectedStock ? (
            <>
              <StockInfo 
                stock={selectedStock} 
                quote={quote}
                loading={loading}
                onTradeClick={() => setShowTradeModal(true)}
              />
              
              <StockChart 
                data={displayHistory?.data}
                symbol={selectedStock.symbol}
                period={chartPeriod}
                onPeriodChange={handlePeriodChange}
              />
              
              {stockHistory && (
                <div className="cache-info">
                  📦 {stockHistory.data.length} days 
                  ({stockHistory.dateRange?.start} to {stockHistory.dateRange?.end})
                  {fetchedSymbols.has(selectedStock.symbol) && ' ✓ Prefetched'}
                </div>
              )}
            </>
          ) : (
            <div className="empty-state">
              <h2>Search for a stock to get started</h2>
              <p>Use the search box on the left to find a ticker</p>
            </div>
          )}
        </main>

        <aside className="sidebar-right">
          <Portfolio 
            cash={portfolio.cash}
            positions={portfolio.positionsArray}
            onReset={handleResetPortfolio}
            timeMachineMode={timemachine.mode}
            timeMachineTime={timemachine.currentTime}
            currentPrices={allPrices}
            quote={quote}
            totalValue={portfolioValue}
          />

          <button 
            className="tx-toggle-btn"
            onClick={() => setShowTransactions(!showTransactions)}
          >
            📜 {showTransactions ? 'Hide' : 'Show'} Transactions ({transactions.transactions.length})
          </button>

          {showTransactions && (
            <TransactionHistory transactions={transactions.transactions} />
          )}
        </aside>
      </div>

      {showTradeModal && selectedStock && (
        <TradeModal
          stock={selectedStock}
          quote={quote}
          cash={portfolio.cash}
          position={portfolio.getPosition(selectedStock.symbol)}
          onClose={() => setShowTradeModal(false)}
          onExecute={handleTrade}
        />
      )}
    </div>
  )
}

export default App
