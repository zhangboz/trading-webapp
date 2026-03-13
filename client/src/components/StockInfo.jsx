function StockInfo({ stock, quote, loading, onTradeClick }) {
  if (loading) {
    return (
      <div className="card stock-info-card">
        <div className="loading-text">Loading stock data...</div>
      </div>
    )
  }

  const price = quote?.price || 0
  const change = quote?.change || 0
  const changePercent = quote?.changePercent || 0
  const isPositive = change >= 0

  return (
    <div className="card stock-info-card">
      <div className="stock-info">
        <div className="stock-header">
          <div className="symbol">{stock.symbol}</div>
          <div className="name">{stock.name}</div>
          {stock.exchange && <div className="exchange">{stock.exchange}</div>}
        </div>
        
        <div className="stock-price">
          <div className="price">${price?.toFixed(2)}</div>
          {quote && (
            <div className={`change ${isPositive ? 'positive' : 'negative'}`}>
              {isPositive ? '+' : ''}{change?.toFixed(2)} ({isPositive ? '+' : ''}{changePercent?.toFixed(2)}%)
            </div>
          )}
        </div>

        <button className="trade-btn" onClick={onTradeClick}>
          Trade
        </button>
      </div>

      {quote && (
        <div className="stock-metrics">
          <div className="metric">
            <div className="metric-label">Open</div>
            <div className="metric-value">${quote.open?.toFixed(2) || '-'}</div>
          </div>
          <div className="metric">
            <div className="metric-label">High</div>
            <div className="metric-value">${quote.high?.toFixed(2) || '-'}</div>
          </div>
          <div className="metric">
            <div className="metric-label">Low</div>
            <div className="metric-value">${quote.low?.toFixed(2) || '-'}</div>
          </div>
          <div className="metric">
            <div className="metric-label">Prev Close</div>
            <div className="metric-value">${quote.prevClose?.toFixed(2) || '-'}</div>
          </div>
        </div>
      )}

      <div className="quote-source">
        {quote?.source && <span>Source: {quote.source}</span>}
      </div>
    </div>
  )
}

export default StockInfo
