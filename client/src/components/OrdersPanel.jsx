import { useId, useState } from 'react'

function OrdersPanel({ orders = [], onCancelOrder, cancellingId = null }) {
  const titleId = useId()
  const [localCancellingId, setLocalCancellingId] = useState(null)
  const [error, setError] = useState('')
  const pendingOrders = Array.isArray(orders) ? orders : []
  const activeCancellingId = cancellingId ?? localCancellingId

  const handleCancel = async (order) => {
    if (!onCancelOrder || activeCancellingId !== null) return
    setError('')
    setLocalCancellingId(order.id)
    try {
      const result = await onCancelOrder(order.id)
      if (result?.error || result?.success === false) {
        throw new Error(result.error || result.message || 'The order could not be cancelled.')
      }
    } catch (cancelError) {
      setError(cancelError.message || 'The order could not be cancelled.')
    } finally {
      setLocalCancellingId(null)
    }
  }

  const formatPrice = (value) => Number(value).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })

  return (
    <section className="card orders-panel" aria-labelledby={titleId}>
      <div className="card-heading-row">
        <h2 className="card-title" id={titleId}>Pending orders</h2>
        {pendingOrders.length > 0 && <span className="count-badge">{pendingOrders.length}</span>}
      </div>

      {pendingOrders.length === 0 ? (
        <div className="empty-card-state">
          <p>No pending orders</p>
          <span>Limit and stop orders will wait here.</span>
        </div>
      ) : (
        <ul className="orders-list" aria-label="Pending orders">
          {pendingOrders.map((order) => {
            const isCancelling = activeCancellingId === order.id
            const hasPrice = Number.isFinite(Number(order.price)) && Number(order.price) > 0
            return (
              <li key={order.id} className="order-item">
                <div className="order-header">
                  <span className={`order-side ${order.side}`}>{String(order.side).toUpperCase()}</span>
                  <strong className="order-symbol">{order.symbol}</strong>
                  <span className="order-status">Pending</span>
                </div>
                <div className="order-details">
                  <span className="order-type">{order.type || order.orderType || 'market'}</span>
                  <span>{order.quantity} share{Number(order.quantity) === 1 ? '' : 's'}</span>
                  {hasPrice && <span>@ {formatPrice(order.price)}</span>}
                </div>
                <button
                  type="button"
                  className="cancel-order-btn"
                  onClick={() => handleCancel(order)}
                  disabled={activeCancellingId !== null || !onCancelOrder}
                  aria-label={`Cancel ${order.side} order for ${order.quantity} ${order.symbol} shares`}
                >
                  {isCancelling ? 'Cancelling...' : 'Cancel order'}
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="component-status" aria-live="polite">
        {activeCancellingId !== null && 'Cancelling order...'}
      </div>
      {error && <div className="error-message compact" role="alert">{error}</div>}
    </section>
  )
}

export default OrdersPanel
