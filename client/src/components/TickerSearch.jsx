import { useState } from 'react'

const API_BASE = '/api'

function TickerSearch({ onSelectStock }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const [rateLimited, setRateLimited] = useState(false)
  const [rateLimitHint, setRateLimitHint] = useState('')

  const handleSearch = async (e) => {
    const value = e.target.value.toUpperCase()
    setQuery(value)

    if (value.length < 1) {
      setResults([])
      setSearched(false)
      setRateLimited(false)
      return
    }

    setLoading(true)
    setSearched(true)
    setRateLimited(false)

    try {
      const res = await fetch(`${API_BASE}/stocks/search?q=${encodeURIComponent(value)}`)
      const data = await res.json()
      setResults(data.results || [])
      
      // Handle rate limit response
      if (data.rateLimited) {
        setRateLimited(true)
        setRateLimitHint(data.hint || 'API rate limited. Try again later.')
      }
    } catch (err) {
      console.error('Search error:', err)
      setResults([])
    } finally {
      setLoading(false)
    }
  }

  const handleSelect = (stock) => {
    onSelectStock(stock)
    setQuery('')
    setResults([])
    setSearched(false)
    setRateLimited(false)
  }

  // Allow manual entry when rate limited or no results
  const handleManualEntry = () => {
    if (query && query.length >= 1) {
      // Create a synthetic stock object for manual entry
      handleSelect({
        symbol: query.toUpperCase(),
        name: query.toUpperCase(),
        exchange: 'Manual Entry'
      })
    }
  }

  // Handle Enter key for manual entry
  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && query && query.length >= 1) {
      // If we have results, select the first one
      if (results.length > 0) {
        handleSelect(results[0])
      } else {
        // Otherwise, try manual entry
        handleManualEntry()
      }
    }
  }

  return (
    <div className="card">
      <div className="card-title">Ticker Search</div>
      <div className="search-container">
        <input
          type="text"
          className="search-input"
          placeholder="Search (e.g., AAPL, MSFT)"
          value={query}
          onChange={handleSearch}
          onKeyDown={handleKeyDown}
        />
        
        {loading && <div className="loading-text">Searching...</div>}
        
        {results.length > 0 && (
          <div className="search-results">
            {results.map((stock, i) => (
              <div 
                key={i} 
                className="search-result-item"
                onClick={() => handleSelect(stock)}
              >
                <div className="symbol">{stock.symbol}</div>
                <div className="name">{stock.name}</div>
                {stock.exchange && <div className="exchange">{stock.exchange}</div>}
              </div>
            ))}
          </div>
        )}

        {rateLimited && (
          <div 
            className="search-result-item" 
            style={{ color: '#f59e0b', cursor: 'pointer' }}
            onClick={handleManualEntry}
          >
            <div className="symbol">⏎ {query}</div>
            <div className="name" style={{ fontSize: '0.85em' }}>
              Press Enter or click to use "{query}" directly
            </div>
          </div>
        )}

        {!loading && searched && query && results.length === 0 && !rateLimited && (
          <div 
            className="search-result-item" 
            style={{ cursor: 'pointer', opacity: 0.7 }}
            onClick={handleManualEntry}
          >
            <div className="symbol">⏎ {query}</div>
            <div className="name" style={{ fontSize: '0.85em' }}>
              No results. Press Enter to try "{query}" directly
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default TickerSearch
