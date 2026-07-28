import { useCallback, useEffect, useMemo, useState } from 'react'
import './App.css'
import OrdersPanel from './components/OrdersPanel'
import Portfolio from './components/Portfolio'
import StockChart from './components/StockChart'
import StockInfo from './components/StockInfo'
import StrategyWorkbench from './components/StrategyWorkbench'
import TickerSearch from './components/TickerSearch'
import TimeMachine from './components/TimeMachine'
import TradeModal from './components/TradeModal'
import TransactionHistory from './components/TransactionHistory'
import { useOrders } from './hooks/useOrders'
import { usePortfolio } from './hooks/usePortfolio'
import { usePriceCache } from './hooks/usePriceCache'
import { useTimeMachine } from './hooks/useTimeMachine'
import { useTransactions } from './hooks/useTransactions'
import { postOrder } from './services/api'
import { formatLocalDate } from './utils/localDate'

const today = () => formatLocalDate(new Date())

function parseRoute() {
  const path = window.location.hash.replace(/^#\/?/, '')
  if (path === 'strategies') return { page: 'strategies' }
  if (path === 'runs') return { page: 'runs' }
  if (path.startsWith('runs/')) return { page: 'runs', runId: decodeURIComponent(path.slice(5)) }
  if (path === 'experiments') return { page: 'experiments' }
  if (path.startsWith('experiments/')) return { page: 'experiments', experimentId: decodeURIComponent(path.slice(12)) }
  if (path === 'portfolio-strategies') return { page: 'portfolio-strategies' }
  if (path.startsWith('portfolio-strategies/')) return {
    page: 'portfolio-strategies',
    portfolioRunId: decodeURIComponent(path.slice(21))
  }
  if (path === 'datasets') return { page: 'datasets' }
  if (path.startsWith('datasets/')) return { page: 'datasets', datasetId: decodeURIComponent(path.slice(9)) }
  return { page: 'trade' }
}

function routeHash(route) {
  if (route.page === 'strategies') return '#/strategies'
  if (route.page === 'runs' && route.runId) return `#/runs/${encodeURIComponent(route.runId)}`
  if (route.page === 'runs') return '#/runs'
  if (route.page === 'experiments' && route.experimentId) return `#/experiments/${encodeURIComponent(route.experimentId)}`
  if (route.page === 'experiments') return '#/experiments'
  if (route.page === 'portfolio-strategies' && route.portfolioRunId) return `#/portfolio-strategies/${encodeURIComponent(route.portfolioRunId)}`
  if (route.page === 'portfolio-strategies') return '#/portfolio-strategies'
  if (route.page === 'datasets' && route.datasetId) return `#/datasets/${encodeURIComponent(route.datasetId)}`
  if (route.page === 'datasets') return '#/datasets'
  return '#/'
}

function findPricePoint(data, isoTime) {
  if (!data?.length) return null
  const date = new Date(isoTime).toISOString().slice(0, 10)
  return data.find(item => item.date === date) || data.filter(item => item.date <= date).at(-1) || null
}

function createQuote(symbol, data, point, source) {
  if (!point) return null
  const index = data.findIndex(item => item.date === point.date)
  const previous = index > 0 ? data[index - 1] : null
  const previousClose = Number(previous?.close ?? point.close)
  const price = Number(point.close)
  const change = price - previousClose

  return {
    symbol,
    price,
    high: Number(point.high),
    low: Number(point.low),
    open: Number(point.open),
    prevClose: previousClose,
    change,
    changePercent: previousClose ? (change / previousClose) * 100 : 0,
    date: point.date,
    source: point.source || source
  }
}

function App() {
  const [route, setRoute] = useState(parseRoute)
  const [selectedStock, setSelectedStock] = useState(null)
  const [stockHistory, setStockHistory] = useState(null)
  const [quote, setQuote] = useState(null)
  const [chartPeriod, setChartPeriod] = useState(365)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [showTradeModal, setShowTradeModal] = useState(false)
  const [showTransactions, setShowTransactions] = useState(false)
  const [allPrices, setAllPrices] = useState({})
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    const onHashChange = () => setRoute(parseRoute())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const navigate = useCallback(nextRoute => {
    const nextHash = routeHash(nextRoute)
    if (window.location.hash === nextHash) setRoute(nextRoute)
    else window.location.hash = nextHash
  }, [])

  const priceCache = usePriceCache()
  const portfolio = usePortfolio()
  const transactions = useTransactions()
  const orders = useOrders()

  const watchedSymbols = useMemo(() => {
    const symbols = new Set(portfolio.positionsArray.map(position => position.symbol))
    if (selectedStock) symbols.add(selectedStock.symbol)
    return [...symbols]
  }, [portfolio.positionsArray, selectedStock])

  const refreshTradingState = useCallback(async () => {
    const results = await Promise.allSettled([
      portfolio.refresh(),
      transactions.refresh(),
      orders.refresh()
    ])
    const rejected = results.find(result => result.status === 'rejected')
    if (rejected) throw rejected.reason
  }, [portfolio.refresh, transactions.refresh, orders.refresh])

  const handleClockPrice = useCallback((symbol, pricePoint) => {
    const price = Number(pricePoint.close ?? pricePoint.price)
    setAllPrices(previous => ({ ...previous, [symbol]: price }))
    if (selectedStock?.symbol === symbol) {
      setQuote(previous => ({
        ...(previous || {}),
        symbol,
        price,
        open: Number(pricePoint.open),
        high: Number(pricePoint.high),
        low: Number(pricePoint.low),
        prevClose: Number(pricePoint.prevClose),
        change: Number(pricePoint.change),
        changePercent: Number(pricePoint.changePercent),
        date: pricePoint.date,
        source: pricePoint.source
      }))
    }
  }, [selectedStock?.symbol])

  const handleGoToDateData = useCallback(async () => {
    setReloadKey(value => value + 1)
  }, [])

  const timemachine = useTimeMachine({
    watchedSymbols,
    onPriceUpdate: handleClockPrice,
    onGoToDate: handleGoToDateData
  })
  const simulationDate = timemachine.currentTime.slice(0, 10)

  useEffect(() => {
    if (!selectedStock) return undefined
    let active = true

    const loadStock = async () => {
      // Keep the existing quote and chart mounted during playback refreshes.
      // The full loading state is only useful for an initial stock selection.
      setLoading(!stockHistory?.data?.length)
      setError(null)

      // Keep a stable history start so playback appends candles instead of
      // dropping the oldest point and replacing the entire chart every tick.
      const from = new Date()
      from.setFullYear(from.getFullYear() - 3)

      try {
        const requestedEnd = timemachine.mode === 'historical' ? simulationDate : today()
        const result = await priceCache.getPrices(
          selectedStock.symbol,
          formatLocalDate(from),
          requestedEnd
        )
        if (!active) return

        const history = { data: result.data || [], dateRange: result.dateRange, source: result.source }
        setStockHistory(previous => {
          const previousData = previous?.data || []
          const nextData = history.data
          const previousFirst = previousData[0]
          const previousLast = previousData.at(-1)
          const nextFirst = nextData[0]
          const nextLast = nextData.at(-1)
          const sameRangeAndLatest = previousData.length === nextData.length
            && previousFirst?.date === nextFirst?.date
            && previousLast?.date === nextLast?.date
            && previousLast?.open === nextLast?.open
            && previousLast?.high === nextLast?.high
            && previousLast?.low === nextLast?.low
            && previousLast?.close === nextLast?.close
            && previousLast?.volume === nextLast?.volume
            && previous?.source === history.source

          return sameRangeAndLatest ? previous : history
        })
        const point = timemachine.mode === 'historical'
          ? findPricePoint(history.data, timemachine.currentTime)
          : history.data.at(-1)
        const nextQuote = createQuote(selectedStock.symbol, history.data, point, result.source)
        setQuote(nextQuote)
        if (nextQuote) {
          setAllPrices(previous => ({ ...previous, [selectedStock.symbol]: nextQuote.price }))
        }
      } catch (requestError) {
        if (!active) return
        setStockHistory(null)
        setQuote(null)
        setError(requestError.message)
      } finally {
        if (active) setLoading(false)
      }
    }

    loadStock()
    return () => {
      active = false
    }
  }, [selectedStock?.symbol, reloadKey, priceCache.getPrices, timemachine.mode, simulationDate])

  useEffect(() => {
    if (timemachine.mode !== 'historical') return
    refreshTradingState().catch(requestError => setError(requestError.message))
  }, [timemachine.currentTime, timemachine.mode, refreshTradingState])

  const handleSelectStock = useCallback(stock => {
    setSelectedStock(stock)
    setStockHistory(null)
    setQuote(null)
    setError(null)
    setNotice(null)
  }, [])

  const handleTrade = useCallback(async tradeDetails => {
    try {
      setError(null)
      setNotice(null)
      const result = await postOrder({
        symbol: tradeDetails.symbol,
        side: tradeDetails.side,
        type: tradeDetails.orderType,
        quantity: Number(tradeDetails.quantity),
        price: tradeDetails.orderType === 'market' ? undefined : Number(tradeDetails.price)
      })

      if (result.portfolio) portfolio.applySnapshot(result.portfolio)
      await Promise.all([transactions.refresh(), orders.refresh()])

      const statusText = result.order?.status === 'pending'
        ? `${tradeDetails.side === 'buy' ? 'Buy' : 'Sell'} order queued for ${tradeDetails.symbol}.`
        : `${tradeDetails.side === 'buy' ? 'Bought' : 'Sold'} ${tradeDetails.quantity} ${tradeDetails.symbol}.`
      setNotice(statusText)
      return { success: true, ...result }
    } catch (requestError) {
      setError(requestError.message)
      return { success: false, error: requestError.message }
    }
  }, [portfolio.applySnapshot, transactions.refresh, orders.refresh])

  const handleResetPortfolio = useCallback(async () => {
    try {
      setError(null)
      await portfolio.reset()
      await Promise.all([transactions.refresh(), orders.refresh()])
      setNotice('Portfolio reset to $10,000.')
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    }
  }, [portfolio.reset, transactions.refresh, orders.refresh])

  const handleCancelOrder = useCallback(async orderId => {
    try {
      setError(null)
      await orders.cancelOrder(orderId)
      await portfolio.refresh()
      setNotice('Pending order cancelled.')
    } catch (requestError) {
      setError(requestError.message)
    }
  }, [orders.cancelOrder, portfolio.refresh])

  const displayHistory = useMemo(() => {
    if (!stockHistory?.data) return null
    let data = stockHistory.data

    if (timemachine.mode === 'historical') {
      const simulationDate = timemachine.currentTime.slice(0, 10)
      data = data.filter(item => item.date <= simulationDate)
    }

    // StockChart owns the visible period. Passing the complete accumulated
    // history allows lightweight-charts to update a single new candle.
    return { ...stockHistory, data }
  }, [stockHistory, timemachine.mode, timemachine.currentTime])

  const portfolioValue = useMemo(() => {
    const prices = { ...allPrices }
    if (selectedStock && quote) prices[selectedStock.symbol] = quote.price
    return portfolio.calculateTotalValue(prices)
  }, [portfolio.calculateTotalValue, allPrices, selectedStock, quote])

  const visibleError = error || portfolio.error || transactions.error || orders.error || timemachine.error
  const isDemoData = String(stockHistory?.source || quote?.source || '').toLowerCase().includes('demo')

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>📈 Paper Trading</h1>
          <span className="subtitle">$10,000 virtual starting balance</span>
        </div>
        <nav className="app-navigation" aria-label="Primary navigation">
          <button type="button" className={route.page === 'trade' ? 'active' : ''} onClick={() => navigate({ page: 'trade' })}>Paper trading</button>
          <button type="button" className={route.page !== 'trade' ? 'active' : ''} onClick={() => navigate({ page: 'strategies' })}>Strategy workbench</button>
        </nav>
        <div className="header-badges">
          {isDemoData && <span className="demo-badge">Demo market data</span>}
          {timemachine.mode === 'historical' && <span className="historical-badge">📜 Backtesting Mode</span>}
        </div>
      </header>

      {route.page === 'trade' ? <div className="main-layout">
        <aside className="sidebar-left" aria-label="Market tools">
          <TickerSearch onSelectStock={handleSelectStock} />
          <OrdersPanel
            orders={orders.orders}
            onCancelOrder={handleCancelOrder}
            cancellingId={orders.cancellingId}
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
            error={timemachine.error}
          />

          <div className="announcements" aria-live="polite">
            {visibleError && <div className="error-banner">{visibleError}</div>}
            {notice && <div className="success-banner">{notice}</div>}
          </div>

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
                onPeriodChange={setChartPeriod}
              />
              {stockHistory && (
                <div className="cache-info">
                  {stockHistory.data.length} trading days · {stockHistory.dateRange?.start} to {stockHistory.dateRange?.end}
                </div>
              )}
            </>
          ) : (
            <div className="empty-state">
              <h2>Choose a stock to start exploring</h2>
              <p>Search by company or ticker, then try a trade or travel back in time.</p>
            </div>
          )}
        </main>

        <aside className="sidebar-right" aria-label="Portfolio summary">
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
            type="button"
            aria-expanded={showTransactions}
            onClick={() => setShowTransactions(value => !value)}
          >
            📜 {showTransactions ? 'Hide' : 'Show'} transactions ({transactions.transactions.length})
          </button>
          {showTransactions && <TransactionHistory transactions={transactions.transactions} />}
        </aside>
      </div> : <StrategyWorkbench route={route} navigate={navigate} />}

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
