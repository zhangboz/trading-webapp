import { useState, useEffect } from 'react'

const API_BASE = '/api'

function TradeModal({ stock, quote, cash, position, onExecute, onClose }) {
  const [side, setSide] = useState('buy')
  const [orderType, setOrderType] = useState('market')
  const [quantity, setQuantity] = useState('')
  const [price, setPrice] = useState('')
  const [preview, setPreview] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  const currentPrice = quote?.price || 0

  // Calculate fee preview
  useEffect(() => {
    const qty = parseFloat(quantity)
    const prc = orderType === 'market' ? currentPrice : parseFloat(price)
    
    if (qty > 0 && prc > 0) {
      fetch(`${API_BASE}/orders/calculate-fees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: qty, price: prc, side })
      })
        .then(res => res.json())
        .then(data => setPreview(data))
        .catch(() => setPreview(null))
    } else {
      setPreview(null)
    }
  }, [quantity, price, orderType, currentPrice, side])

  const handleSubmit = async () => {
    setLoading(true)
    setError(null)

    try {
      const qty = parseFloat(quantity)
      const prc = orderType === 'market' ? currentPrice : parseFloat(price)
      const fee = preview?.fees?.totalFees || 0

      // Execute trade via callback (frontend)
      const result = onExecute({
        symbol: stock.symbol,
        side,
        quantity: qty,
        price: prc,
        fee,
        orderType
      })

      if (result.error) {
        throw new Error(result.error)
      }

      onClose()
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  const maxSell = position?.quantity || 0
  const maxBuy = cash ? Math.floor(cash / (currentPrice || 1)) : 0

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Trade {stock.symbol}</h2>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>

        <div className="modal-body">
          {/* Price info */}
          <div className="trade-price-info">
            <span className="stock-name">{stock.name}</span>
            <span className="current-price">${currentPrice?.toFixed(2)}</span>
          </div>

          {/* Buy/Sell Toggle */}
          <div className="trade-toggle">
            <button 
              className={`toggle-btn ${side === 'buy' ? 'active buy' : ''}`}
              onClick={() => setSide('buy')}
            >
              Buy
            </button>
            <button 
              className={`toggle-btn ${side === 'sell' ? 'active sell' : ''}`}
              onClick={() => setSide('sell')}
            >
              Sell
            </button>
          </div>

          {/* Order Type */}
          <div className="form-group">
            <label>Order Type</label>
            <select value={orderType} onChange={e => setOrderType(e.target.value)}>
              <option value="market">Market</option>
              <option value="limit">Limit</option>
              <option value="stop">Stop</option>
            </select>
          </div>

          {/* Quantity */}
          <div className="form-group">
            <label>Quantity</label>
            <input
              type="number"
              value={quantity}
              onChange={e => setQuantity(e.target.value)}
              placeholder="0"
              min="0"
              step="1"
            />
            <div className="quantity-hints">
              {side === 'buy' && (
                <button 
                  className="hint-btn"
                  onClick={() => setQuantity(Math.floor(maxBuy))}
                >
                  Max: {maxBuy}
                </button>
              )}
              {side === 'sell' && maxSell > 0 && (
                <button 
                  className="hint-btn"
                  onClick={() => setQuantity(Math.floor(maxSell))}
                >
                  Max: {Math.floor(maxSell)}
                </button>
              )}
            </div>
          </div>

          {/* Price (for limit/stop orders) */}
          {orderType !== 'market' && (
            <div className="form-group">
              <label>{orderType === 'limit' ? 'Limit Price' : 'Stop Price'}</label>
              <input
                type="number"
                value={price}
                onChange={e => setPrice(e.target.value)}
                placeholder="0.00"
                min="0"
                step="0.01"
              />
            </div>
          )}

          {/* Fee Preview */}
          {preview && (
            <div className="fee-preview">
              <div className="fee-row">
                <span>Trade Value</span>
                <span>${preview.tradeValue.toFixed(2)}</span>
              </div>
              <div className="fee-row">
                <span>Commission</span>
                <span>${preview.fees.commission.toFixed(2)}</span>
              </div>
              <div className="fee-row">
                <span>Spread Cost</span>
                <span>${preview.fees.spreadCost.toFixed(2)}</span>
              </div>
              {side === 'sell' && (
                <div className="fee-row">
                  <span>SEC Fee</span>
                  <span>${preview.fees.secFee.toFixed(4)}</span>
                </div>
              )}
              <div className="fee-row total">
                <span>Total Fees</span>
                <span>${preview.fees.totalFees.toFixed(2)}</span>
              </div>
              <div className="fee-row grand-total">
                <span>{side === 'buy' ? 'Total Cost' : 'Net Proceeds'}</span>
                <span>${preview.total.toFixed(2)}</span>
              </div>
            </div>
          )}

          {error && <div className="error-message">{error}</div>}

          {/* Submit */}
          <button 
            className={`submit-btn ${side}`}
            onClick={handleSubmit}
            disabled={loading || !quantity || (orderType !== 'market' && !price)}
          >
            {loading ? 'Processing...' : `${side === 'buy' ? 'Buy' : 'Sell'} ${stock.symbol}`}
          </button>
        </div>
      </div>
    </div>
  )
}

export default TradeModal
