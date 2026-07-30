import { useId } from 'react'

const asFiniteNumber = (value) => {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function StockInfo({ stock, quote, loading, onTradeClick }) {
  const titleId = useId()
  const quoteStatusId = useId()

  if (loading) {
    return (
      <section className="card stock-info-card" aria-live="polite" aria-busy="true">
        <div className="loading-text">Loading stock data...</div>
      </section>
    )
  }

  const price = asFiniteNumber(quote?.price)
  const change = asFiniteNumber(quote?.change) ?? 0
  const changePercent = asFiniteNumber(quote?.changePercent) ?? 0
  const hasValidQuote = price !== null && price > 0
  const isPositive = change >= 0
  const formatMetric = (value) => {
    const number = asFiniteNumber(value)
    return number !== null && number > 0 ? `$${number.toFixed(2)}` : '-'
  }

  return (
    <section className="card stock-info-card" aria-labelledby={titleId}>
      <div className="stock-info">
        <div className="stock-header">
          <h2 className="symbol" id={titleId}>{stock.symbol}</h2>
          <div className="name">{stock.name || stock.symbol}</div>
          {stock.exchange && <div className="exchange">{stock.exchange}</div>}
        </div>

        <div className="stock-price" aria-live="polite">
          <div className={`price ${!hasValidQuote ? 'unavailable' : ''}`}>
            {hasValidQuote ? `$${price.toFixed(2)}` : 'No quote'}
          </div>
          {hasValidQuote && quote && (
            <div className={`change ${isPositive ? 'positive' : 'negative'}`}>
              {isPositive ? '+' : ''}{change.toFixed(2)} ({isPositive ? '+' : ''}{changePercent.toFixed(2)}%)
            </div>
          )}
        </div>

        <button
          type="button"
          className="trade-btn"
          onClick={onTradeClick}
          disabled={!hasValidQuote}
          aria-describedby={!hasValidQuote ? quoteStatusId : undefined}
        >
          Trade {stock.symbol}
        </button>
      </div>

      {!hasValidQuote && (
        <p id={quoteStatusId} className="inline-notice" role="status">
          Trading is unavailable until price data loads for this ticker.
        </p>
      )}

      {quote && (
        <dl className="stock-metrics">
          <div className="metric"><dt className="metric-label">Open</dt><dd className="metric-value">{formatMetric(quote.open)}</dd></div>
          <div className="metric"><dt className="metric-label">High</dt><dd className="metric-value">{formatMetric(quote.high)}</dd></div>
          <div className="metric"><dt className="metric-label">Low</dt><dd className="metric-value">{formatMetric(quote.low)}</dd></div>
          <div className="metric"><dt className="metric-label">Previous close</dt><dd className="metric-value">{formatMetric(quote.prevClose)}</dd></div>
        </dl>
      )}

      {quote?.source && <div className="quote-source">Source: {quote.source}</div>}
    </section>
  )
}

export default StockInfo
