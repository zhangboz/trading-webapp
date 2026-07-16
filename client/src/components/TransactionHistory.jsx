import { useId } from 'react'

const formatMoney = (value) => Number(value || 0).toLocaleString('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})

const formatTimestamp = (value) => {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Time unavailable'
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function TransactionHistory({ transactions = [] }) {
  const titleId = useId()
  const safeTransactions = Array.isArray(transactions) ? transactions : []

  return (
    <section className="card transaction-history" aria-labelledby={titleId}>
      <div className="card-heading-row">
        <h2 className="card-title" id={titleId}>Transaction history</h2>
        {safeTransactions.length > 0 && <span className="count-badge">{safeTransactions.length}</span>}
      </div>

      {safeTransactions.length === 0 ? (
        <div className="empty-card-state">
          <p>No transactions yet</p>
          <span>Completed trades will appear here.</span>
        </div>
      ) : (
        <ol className="transactions-list">
          {safeTransactions.map((transaction, index) => {
            const isBuy = transaction.side === 'buy'
            const total = Math.abs(Number(transaction.total) || 0)
            const timestamp = transaction.timestamp || transaction.createdAt || transaction.created_at
            return (
              <li key={transaction.id ?? `${transaction.symbol}-${timestamp}-${index}`} className={`transaction-item ${transaction.side}`}>
                <div className="tx-main">
                  <span className={`tx-side ${transaction.side}`}>{isBuy ? 'Buy' : 'Sell'}</span>
                  <strong className="tx-symbol">{transaction.symbol}</strong>
                  <span className="tx-quantity">{transaction.quantity} share{Number(transaction.quantity) === 1 ? '' : 's'}</span>
                </div>
                <div className="tx-details">
                  <strong className={`tx-total ${isBuy ? 'negative' : 'positive'}`}>
                    {isBuy ? '-' : '+'}{formatMoney(total)}
                  </strong>
                  <span className="tx-price">at {formatMoney(transaction.price)}</span>
                  {Number(transaction.fee) > 0 && <span className="tx-fee">{formatMoney(transaction.fee)} fee</span>}
                  <time className="tx-time" dateTime={timestamp}>{formatTimestamp(timestamp)}</time>
                </div>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

export default TransactionHistory
