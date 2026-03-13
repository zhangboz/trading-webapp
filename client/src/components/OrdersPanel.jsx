function OrdersPanel({ orders, onCancelOrder }) {
  if (!orders || orders.length === 0) {
    return (
      <div className="card">
        <div className="card-title">Pending Orders</div>
        <div className="no-orders">No pending orders</div>
      </div>
    )
  }

  return (
    <div className="card">
      <div className="card-title">Pending Orders</div>
      
      <div className="orders-list">
        {orders.map(order => (
          <div key={order.id} className="order-item">
            <div className="order-header">
              <span className={`order-side ${order.side}`}>{order.side.toUpperCase()}</span>
              <span className="order-symbol">{order.symbol}</span>
            </div>
            <div className="order-details">
              <span className="order-type">{order.type}</span>
              <span className="order-qty">{order.quantity} shares</span>
              {order.price && <span className="order-price">@ ${order.price.toFixed(2)}</span>}
            </div>
            <button 
              className="cancel-order-btn"
              onClick={() => onCancelOrder(order.id)}
            >
              Cancel
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

export default OrdersPanel
