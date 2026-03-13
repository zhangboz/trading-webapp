function ChartPlaceholder({ data, loading }) {
  if (loading) {
    return <div className="chart-placeholder loading">Loading chart...</div>
  }

  if (!data || data.length === 0) {
    return (
      <div className="chart-placeholder">
        <span>Select a stock to view chart</span>
      </div>
    )
  }

  // Simple text-based chart visualization (placeholder for real charts in Phase 2)
  const prices = data.map(d => d.close)
  const minPrice = Math.min(...prices)
  const maxPrice = Math.max(...prices)
  const range = maxPrice - minPrice || 1

  return (
    <div className="card" style={{ flex: 1 }}>
      <div className="card-title">Price History (30 Days)</div>
      <div className="chart-placeholder" style={{ flexDirection: 'column', gap: '8px' }}>
        <span style={{ marginBottom: '16px' }}>
          📊 Chart coming in Phase 2
        </span>
        <div style={{ 
          display: 'flex', 
          alignItems: 'flex-end', 
          gap: '2px', 
          height: '100px' 
        }}>
          {data.slice(-20).map((d, i) => {
            const height = ((d.close - minPrice) / range) * 80 + 20
            return (
              <div 
                key={i}
                style={{
                  width: '8px',
                  height: `${height}px`,
                  backgroundColor: '#58a6ff',
                  borderRadius: '2px',
                  opacity: 0.7
                }}
                title={`${d.date}: $${d.close.toFixed(2)}`}
              />
            )
          })}
        </div>
        <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
          {data[0]?.date} → {data[data.length - 1]?.date}
        </div>
      </div>
    </div>
  )
}

export default ChartPlaceholder
