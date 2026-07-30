import { useId, useState } from 'react'

const formatMoney = (value) => Number(value || 0).toLocaleString('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})

function Portfolio({
  cash = 0,
  positions = [],
  onReset,
  timeMachineMode,
  timeMachineTime,
  currentPrices = {},
  quote,
  totalValue
}) {
  const resetDescriptionId = useId()
  const [confirmingReset, setConfirmingReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetError, setResetError] = useState('')
  const safePositions = Array.isArray(positions) ? positions : []

  const getPositionPrice = (symbol) => {
    const cachedPrice = Number(currentPrices?.[symbol])
    if (Number.isFinite(cachedPrice) && cachedPrice > 0) return cachedPrice
    const selectedPrice = Number(quote?.price)
    if (quote?.symbol === symbol && Number.isFinite(selectedPrice) && selectedPrice > 0) return selectedPrice
    return null
  }

  const positionsValue = safePositions.reduce((total, position) => {
    const price = getPositionPrice(position.symbol) ?? (Number(position.averageCost) || 0)
    return total + (Number(position.quantity) || 0) * price
  }, 0)
  const calculatedTotal = Number(cash || 0) + positionsValue
  const numericTotalValue = Number(totalValue)
  const displayTotalValue = Number.isFinite(numericTotalValue) ? numericTotalValue : calculatedTotal

  const handleConfirmedReset = async () => {
    setResetting(true)
    setResetError('')
    try {
      const result = await onReset?.()
      if (!onReset || result?.error || result?.success === false) {
        throw new Error(result?.error || result?.message || 'The portfolio could not be reset.')
      }
      setConfirmingReset(false)
    } catch (error) {
      setResetError(error.message || 'The portfolio could not be reset.')
    } finally {
      setResetting(false)
    }
  }

  return (
    <section className="portfolio" aria-label="Portfolio overview">
      <div className="portfolio-summary-grid">
        <div className="card portfolio-section summary-card">
          <h2 className="card-title">Cash balance</h2>
          <div className="cash-balance">{formatMoney(cash)}</div>
        </div>

        <div className="card portfolio-section summary-card">
          <h2 className="card-title">Total value</h2>
          <div className="total-value">{formatMoney(displayTotalValue)}</div>
        </div>
      </div>

      <div className="card portfolio-section">
        <div className="card-heading-row">
          <h2 className="card-title">Positions</h2>
          {safePositions.length > 0 && <span className="count-badge">{safePositions.length}</span>}
        </div>

        {safePositions.length > 0 ? (
          <ul className="positions-list" aria-label="Open positions">
            {safePositions.map((position) => {
              const quantity = Number(position.quantity) || 0
              const averageCost = Number(position.averageCost) || 0
              const currentPrice = getPositionPrice(position.symbol) ?? averageCost
              const marketValue = quantity * currentPrice
              const costBasis = quantity * averageCost
              const profitLoss = marketValue - costBasis
              const profitLossPercent = costBasis > 0 ? (profitLoss / costBasis) * 100 : 0

              return (
                <li key={position.symbol} className="position-item">
                  <div className="position-summary">
                    <strong className="position-symbol">{position.symbol}</strong>
                    <span className="position-quantity">
                      {quantity} share{quantity === 1 ? '' : 's'} at {formatMoney(averageCost)}
                    </span>
                  </div>
                  <div className="position-details">
                    <div className="position-value">{formatMoney(marketValue)}</div>
                    <div className={`position-pl ${profitLoss >= 0 ? 'positive' : 'negative'}`}>
                      {profitLoss >= 0 ? '+' : ''}{formatMoney(profitLoss)} ({profitLoss >= 0 ? '+' : ''}{profitLossPercent.toFixed(1)}%)
                    </div>
                    {timeMachineMode === 'historical' && timeMachineTime && (
                      <div className="quote-date">As of {new Date(timeMachineTime).toLocaleDateString()}</div>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="empty-card-state">
            <p>No positions yet</p>
            <span>Your completed trades will appear here.</span>
          </div>
        )}
      </div>

      {!confirmingReset ? (
        <button
          type="button"
          className="reset-btn"
          onClick={() => {
            setResetError('')
            setConfirmingReset(true)
          }}
        >
          Reset portfolio
        </button>
      ) : (
        <div className="reset-confirm" aria-describedby={resetDescriptionId}>
          <p id={resetDescriptionId}>
            <strong>Reset to $10,000?</strong>
            <span>This clears every position, pending order, and transaction.</span>
          </p>
          <div className="reset-confirm-actions">
            <button type="button" className="secondary-btn" onClick={() => setConfirmingReset(false)} disabled={resetting}>
              Keep portfolio
            </button>
            <button type="button" className="danger-btn" onClick={handleConfirmedReset} disabled={resetting}>
              {resetting ? 'Resetting...' : 'Yes, reset'}
            </button>
          </div>
        </div>
      )}

      {resetError && <div className="error-message compact" role="alert">{resetError}</div>}
    </section>
  )
}

export default Portfolio
