function TransactionHistory({ transactions }) {
  if (!transactions || transactions.length === 0) {
    return (
      <div className="card">
        <div className="card-title">📜 Transaction History</div>
        <div className="no-transactions">
          No transactions yet.<br />
          Your trades will appear here.
        </div>
      </div>
    )
  }

  const formatTimestamp = (isoString) => {
    const date = new Date(isoString)
    return date.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  const formatMoney = (value) => {
    return '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }

  return (
    <div className="card transaction-history">
      <div className="card-title">📜 Transaction History</div>
      <div className="transactions-list">
        {transactions.map((t) => (
          <div key={t.id} className={`transaction-item ${t.side}`}>
            <div className="tx-main">
              <span className={`tx-side ${t.side}`}>
                {t.side === 'buy' ? '📈 BUY' : '📉 SELL'}
              </span>
              <span className="tx-symbol">{t.symbol}</span>
              <span className="tx-quantity">{t.quantity} shares</span>
              <span className="tx-price">@ {formatMoney(t.price)}</span>
            </div>
            <div className="tx-details">
              <span className="tx-total">
                {t.side === 'buy' ? '-' : '+'}{formatMoney(t.total)}
              </span>
              {t.fee > 0 && (
                <span className="tx-fee">(fee: {formatMoney(t.fee)})</span>
              )}
              <span className="tx-time">{formatTimestamp(t.timestamp)}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export default TransactionHistory
