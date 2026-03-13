function Portfolio({ cash, positions, onReset, timeMachineMode, timeMachineTime, currentPrices, quote, totalValue }) {
  // Derive position quotes from currentPrices or quote
  const getPositionPrice = (symbol) => {
    if (currentPrices[symbol]) return currentPrices[symbol]
    if (quote && quote.symbol === symbol) return quote.price
    return null
  }

  // Calculate positions value
  const positionsValue = positions.reduce((total, pos) => {
    const price = getPositionPrice(pos.symbol) || pos.averageCost
    return total + (pos.quantity * price)
  }, 0)

  // Use passed totalValue or calculate
  const displayTotalValue = totalValue ?? (cash + positionsValue)

  return (
    <div>
      <div className="card portfolio-section">
        <div className="card-title">Cash Balance</div>
        <div className="cash-balance">
          ${cash?.toLocaleString('en-US', { minimumFractionDigits: 2 }) || '0.00'}
        </div>
      </div>

      <div className="card portfolio-section">
        <div className="card-title">Positions</div>
        {positions && positions.length > 0 ? (
          <div className="positions-list">
            {positions.map((pos, i) => {
              const currentPrice = getPositionPrice(pos.symbol) || pos.averageCost
              const marketValue = pos.quantity * currentPrice
              const costBasis = pos.quantity * pos.averageCost
              const pl = marketValue - costBasis
              const plPercent = costBasis > 0 ? ((pl / costBasis) * 100) : 0
              
              return (
                <div key={i} className="position-item">
                  <div>
                    <div className="position-symbol">{pos.symbol}</div>
                    <div className="position-quantity">
                      {pos.quantity} shares @ ${pos.averageCost?.toFixed(2)}
                    </div>
                  </div>
                  <div className="position-details">
                    <div className="position-value">
                      ${marketValue.toFixed(2)}
                    </div>
                    <div className={`position-pl ${pl >= 0 ? 'positive' : 'negative'}`}>
                      {pl >= 0 ? '+' : ''}{pl.toFixed(2)} ({pl >= 0 ? '+' : ''}{plPercent.toFixed(1)}%)
                    </div>
                    {timeMachineMode === 'historical' && (
                      <div className="quote-date">as of {new Date(timeMachineTime).toLocaleDateString()}</div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="no-positions">
            No positions yet.<br />
            Start trading to build your portfolio!
          </div>
        )}
      </div>

      <div className="card portfolio-section">
        <div className="card-title">Total Value</div>
        <div className="total-value">
          ${displayTotalValue.toLocaleString('en-US', { minimumFractionDigits: 2 })}
        </div>
      </div>

      <button className="reset-btn" onClick={onReset}>
        🔄 Reset Portfolio ($10,000)
      </button>
    </div>
  )
}

export default Portfolio
