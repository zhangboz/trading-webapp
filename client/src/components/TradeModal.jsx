import { useEffect, useId, useMemo, useRef, useState } from 'react'

const API_BASE = '/api'

const ORDER_TYPES = [
  { value: 'market', label: 'Market' },
  { value: 'limit', label: 'Limit' },
  { value: 'stop', label: 'Stop' }
]

const isPositiveNumber = (value) => Number.isFinite(Number(value)) && Number(value) > 0

const estimateBuyCost = (quantity, price) => {
  const tradeValue = quantity * price
  const commission = Math.max(quantity * 0.01, 1)
  const spreadCost = tradeValue * 0.0005
  return tradeValue + commission + spreadCost
}

function calculateMaxBuy(cash, price) {
  const availableCash = Number(cash)
  if (!Number.isFinite(availableCash) || availableCash <= 0 || !isPositiveNumber(price)) return 0

  let low = 0
  let high = Math.floor(availableCash / Number(price))
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (estimateBuyCost(middle, Number(price)) <= availableCash) low = middle
    else high = middle - 1
  }
  return low
}

function TradeModal({ stock, quote, cash, position, onExecute, onClose }) {
  const titleId = useId()
  const descriptionId = useId()
  const orderTypeId = useId()
  const quantityId = useId()
  const priceId = useId()
  const dialogRef = useRef(null)
  const quantityRef = useRef(null)
  const [side, setSide] = useState('buy')
  const [orderType, setOrderType] = useState('market')
  const [quantity, setQuantity] = useState('')
  const [price, setPrice] = useState('')
  const [preview, setPreview] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const currentPrice = Number(quote?.price)
  const hasValidQuote = Number.isFinite(currentPrice) && currentPrice > 0
  const enteredPrice = Number(price)
  const effectivePrice = orderType === 'market' ? currentPrice : enteredPrice
  const parsedQuantity = Number(quantity)
  const maxSell = Math.max(0, Math.floor(Number(position?.quantity) || 0))
  const maxBuy = useMemo(
    () => calculateMaxBuy(cash, effectivePrice),
    [cash, effectivePrice]
  )

  useEffect(() => {
    const previouslyFocused = document.activeElement
    const frame = window.requestAnimationFrame(() => quantityRef.current?.focus())
    return () => {
      window.cancelAnimationFrame(frame)
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus()
    }
  }, [])

  useEffect(() => {
    const handleDocumentKeyDown = (event) => {
      if (event.key === 'Escape' && !loading) {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', handleDocumentKeyDown)
    return () => document.removeEventListener('keydown', handleDocumentKeyDown)
  }, [loading, onClose])

  useEffect(() => {
    if (orderType !== 'market' && !price && hasValidQuote) {
      setPrice(currentPrice.toFixed(2))
    }
  }, [orderType, price, currentPrice, hasValidQuote])

  useEffect(() => {
    const validQuantity = Number.isInteger(parsedQuantity) && parsedQuantity > 0
    if (!validQuantity || !isPositiveNumber(effectivePrice)) {
      setPreview(null)
      setPreviewLoading(false)
      return undefined
    }

    setPreview(null)
    const controller = new AbortController()
    const timeoutId = window.setTimeout(async () => {
      setPreviewLoading(true)
      try {
        const response = await fetch(`${API_BASE}/orders/calculate-fees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ quantity: parsedQuantity, price: effectivePrice, side }),
          signal: controller.signal
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data.error || 'Fee estimate unavailable')
        setPreview(data)
      } catch (requestError) {
        if (requestError.name !== 'AbortError') setPreview(null)
      } finally {
        if (!controller.signal.aborted) setPreviewLoading(false)
      }
    }, 180)

    return () => {
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [parsedQuantity, effectivePrice, side])

  const validationMessage = () => {
    if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0 || !Number.isInteger(parsedQuantity)) {
      return 'Quantity must be a positive whole number.'
    }
    if (!isPositiveNumber(effectivePrice)) {
      return orderType === 'market'
        ? 'A valid current quote is required for a market order.'
        : 'Enter a valid price greater than zero.'
    }
    if (side === 'buy' && parsedQuantity > maxBuy) {
      return `This order exceeds your available cash. The estimated maximum is ${maxBuy} share${maxBuy === 1 ? '' : 's'}.`
    }
    if (side === 'sell' && parsedQuantity > maxSell) {
      return `You can sell up to ${maxSell} share${maxSell === 1 ? '' : 's'}.`
    }
    return ''
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    setError('')

    const validationError = validationMessage()
    if (validationError) {
      setError(validationError)
      return
    }

    setLoading(true)
    try {
      const estimatedFees = Math.max(parsedQuantity * 0.01, 1) + (parsedQuantity * effectivePrice * 0.0005)
      const fee = Number(preview?.fees?.totalFees ?? estimatedFees)
      const result = await onExecute({
        symbol: stock.symbol,
        side,
        quantity: parsedQuantity,
        price: effectivePrice,
        fee,
        orderType
      })

      if (result?.error || result?.success === false) {
        throw new Error(result.error || result.message || 'The order was rejected.')
      }

      onClose()
    } catch (submitError) {
      setError(submitError.message || 'The order could not be submitted. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  const selectOrderType = (nextOrderType) => {
    setOrderType(nextOrderType)
    setError('')
  }

  const handleOrderTypeKeyDown = (event, index) => {
    const keyDirections = {
      ArrowLeft: -1,
      ArrowUp: -1,
      ArrowRight: 1,
      ArrowDown: 1
    }
    let nextIndex

    if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = ORDER_TYPES.length - 1
    else if (keyDirections[event.key]) {
      nextIndex = (index + keyDirections[event.key] + ORDER_TYPES.length) % ORDER_TYPES.length
    } else return

    event.preventDefault()
    const nextOrderType = ORDER_TYPES[nextIndex].value
    selectOrderType(nextOrderType)
    event.currentTarget.parentElement
      ?.querySelector(`[data-order-type="${nextOrderType}"]`)
      ?.focus()
  }

  const handleDialogKeyDown = (event) => {
    if (event.key !== 'Tab' || !dialogRef.current) return
    const focusable = Array.from(dialogRef.current.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    ))
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const quoteUnavailable = orderType === 'market' && !hasValidQuote
  const formatMoney = (value, digits = 2) => Number(value || 0).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  })

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !loading) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onKeyDown={handleDialogKeyDown}
      >
        <div className="modal-header">
          <div>
            <p className="eyebrow">New order</p>
            <h2 id={titleId}>Trade {stock.symbol}</h2>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            disabled={loading}
            aria-label={`Close trade dialog for ${stock.symbol}`}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSubmit} noValidate>
          <p id={descriptionId} className="sr-only">
            Choose an order side, order type, quantity, and price to place a paper trade.
          </p>

          <div className="trade-price-info">
            <span className="stock-name">{stock.name || stock.symbol}</span>
            <span className={`current-price ${!hasValidQuote ? 'unavailable' : ''}`}>
              {hasValidQuote ? formatMoney(currentPrice) : 'Quote unavailable'}
            </span>
          </div>

          {quoteUnavailable && (
            <div className="inline-notice" role="status">
              Market orders are disabled until a valid quote is available. You can close this dialog and try another ticker.
            </div>
          )}

          <fieldset className="trade-side-fieldset">
            <legend className="sr-only">Order side</legend>
            <div className="trade-toggle">
              <button
                type="button"
                className={`toggle-btn ${side === 'buy' ? 'active buy' : ''}`}
                onClick={() => {
                  setSide('buy')
                  setError('')
                }}
                aria-pressed={side === 'buy'}
              >
                Buy
              </button>
              <button
                type="button"
                className={`toggle-btn ${side === 'sell' ? 'active sell' : ''}`}
                onClick={() => {
                  setSide('sell')
                  setError('')
                }}
                aria-pressed={side === 'sell'}
              >
                Sell
              </button>
            </div>
          </fieldset>

          <fieldset className="order-type-fieldset">
            <legend id={orderTypeId}>Order type</legend>
            <div className="order-type-toggle" role="radiogroup" aria-labelledby={orderTypeId}>
              {ORDER_TYPES.map((type, index) => (
                <button
                  key={type.value}
                  type="button"
                  className={`order-type-btn ${orderType === type.value ? 'active' : ''}`}
                  role="radio"
                  aria-checked={orderType === type.value}
                  tabIndex={orderType === type.value ? 0 : -1}
                  data-order-type={type.value}
                  onClick={() => selectOrderType(type.value)}
                  onKeyDown={(event) => handleOrderTypeKeyDown(event, index)}
                >
                  {type.label}
                </button>
              ))}
            </div>
          </fieldset>

          <div className="form-group">
            <div className="label-row">
              <label htmlFor={quantityId}>Quantity</label>
              <span className="field-context">
                {side === 'buy' ? `${maxBuy} max` : `${maxSell} owned`}
              </span>
            </div>
            <input
              ref={quantityRef}
              id={quantityId}
              type="number"
              value={quantity}
              onChange={(event) => {
                setQuantity(event.target.value)
                setError('')
              }}
              placeholder="Number of shares"
              min="1"
              step="1"
              inputMode="numeric"
              aria-invalid={Boolean(quantity) && (!Number.isInteger(parsedQuantity) || parsedQuantity <= 0)}
              required
            />
            <div className="quantity-hints">
              <button
                type="button"
                className="hint-btn"
                onClick={() => setQuantity(String(side === 'buy' ? maxBuy : maxSell))}
                disabled={(side === 'buy' ? maxBuy : maxSell) < 1}
              >
                Use maximum
              </button>
              <span className="form-hint">Whole shares only</span>
            </div>
          </div>

          {orderType !== 'market' && (
            <div className="form-group">
              <label htmlFor={priceId}>{orderType === 'limit' ? 'Limit price' : 'Stop price'}</label>
              <input
                id={priceId}
                type="number"
                value={price}
                onChange={(event) => {
                  setPrice(event.target.value)
                  setError('')
                }}
                placeholder="0.00"
                min="0.01"
                step="0.01"
                inputMode="decimal"
                aria-invalid={Boolean(price) && !isPositiveNumber(price)}
                required
              />
            </div>
          )}

          <div className="preview-region" aria-live="polite">
            {previewLoading && <div className="loading-text compact">Calculating fees…</div>}
            {preview && !previewLoading && (
              <div className="fee-preview">
                <div className="fee-row"><span>Trade value</span><span>{formatMoney(preview.tradeValue)}</span></div>
                <div className="fee-row"><span>Commission</span><span>{formatMoney(preview.fees.commission)}</span></div>
                <div className="fee-row"><span>Spread cost</span><span>{formatMoney(preview.fees.spreadCost)}</span></div>
                {side === 'sell' && Number(preview.fees.secFee) > 0 && (
                  <div className="fee-row"><span>SEC fee</span><span>{formatMoney(preview.fees.secFee, 4)}</span></div>
                )}
                <div className="fee-row total"><span>Total fees</span><span>{formatMoney(preview.fees.totalFees)}</span></div>
                <div className="fee-row grand-total">
                  <span>{side === 'buy' ? 'Estimated total' : 'Estimated proceeds'}</span>
                  <span>{formatMoney(preview.total)}</span>
                </div>
              </div>
            )}
          </div>

          {error && <div className="error-message" role="alert">{error}</div>}

          <button
            type="submit"
            className={`submit-btn ${side}`}
            disabled={loading || quoteUnavailable}
          >
            {loading ? 'Submitting order…' : `${side === 'buy' ? 'Buy' : 'Sell'} ${stock.symbol}`}
          </button>
        </form>
      </div>
    </div>
  )
}

export default TradeModal
