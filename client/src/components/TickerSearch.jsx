import { useEffect, useId, useMemo, useState } from 'react'

const API_BASE = '/api'
const SEARCH_DELAY_MS = 300

function TickerSearch({ onSelectStock }) {
  const inputId = useId()
  const listboxId = useId()
  const statusId = useId()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const [message, setMessage] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)

  const normalizedQuery = query.trim().toUpperCase()
  const showManualEntry = searched && normalizedQuery && results.length === 0
  const optionCount = results.length + (showManualEntry ? 1 : 0)
  const isExpanded = optionCount > 0

  useEffect(() => {
    if (!normalizedQuery) {
      setResults([])
      setSearched(false)
      setLoading(false)
      setMessage('')
      setActiveIndex(-1)
      return undefined
    }

    const controller = new AbortController()
    const timeoutId = window.setTimeout(async () => {
      setLoading(true)
      setSearched(false)
      setMessage('')

      try {
        const response = await fetch(
          `${API_BASE}/stocks/search?q=${encodeURIComponent(normalizedQuery)}`,
          { signal: controller.signal }
        )
        const data = await response.json().catch(() => ({}))

        if (!response.ok) {
          const fallback = response.status === 429
            ? 'Search is temporarily rate-limited.'
            : 'Ticker search is unavailable.'
          throw new Error(data.error || data.message || fallback)
        }

        const nextResults = Array.isArray(data.results) ? data.results : []
        setResults(nextResults)
        setSearched(true)
        setActiveIndex(0)

        if (data.rateLimited) {
          setMessage(data.hint || 'Search is temporarily rate-limited. You can still use the ticker directly.')
          setResults([])
        } else if (nextResults.length === 0) {
          setMessage(`No matches found. Use ${normalizedQuery} directly if it is a valid ticker.`)
        }
      } catch (error) {
        if (error.name === 'AbortError') return
        setResults([])
        setSearched(true)
        setActiveIndex(0)
        const detail = error.message || 'Ticker search failed.'
        setMessage(`${detail} You can still use ${normalizedQuery} directly.`)
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }, SEARCH_DELAY_MS)

    return () => {
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [normalizedQuery])

  const options = useMemo(() => {
    const stockOptions = results.map((stock) => ({ type: 'stock', stock }))
    if (showManualEntry) stockOptions.push({ type: 'manual' })
    return stockOptions
  }, [results, showManualEntry])

  const clearSearch = () => {
    setQuery('')
    setResults([])
    setSearched(false)
    setMessage('')
    setActiveIndex(-1)
  }

  const selectStock = async (stock) => {
    try {
      await onSelectStock(stock)
      clearSearch()
    } catch (error) {
      setMessage(error.message || `Could not load ${stock.symbol}.`)
    }
  }

  const selectManualEntry = () => {
    if (!normalizedQuery) return
    selectStock({
      symbol: normalizedQuery,
      name: normalizedQuery,
      exchange: 'Manual entry'
    })
  }

  const chooseOption = (index) => {
    const option = options[index]
    if (!option) return
    if (option.type === 'stock') selectStock(option.stock)
    else selectManualEntry()
  }

  const handleKeyDown = (event) => {
    if (event.key === 'ArrowDown' && optionCount > 0) {
      event.preventDefault()
      setActiveIndex((current) => (current + 1 + optionCount) % optionCount)
    } else if (event.key === 'ArrowUp' && optionCount > 0) {
      event.preventDefault()
      setActiveIndex((current) => (current - 1 + optionCount) % optionCount)
    } else if (event.key === 'Enter' && normalizedQuery && !loading) {
      event.preventDefault()
      if (optionCount > 0) chooseOption(activeIndex >= 0 ? activeIndex : 0)
      else selectManualEntry()
    } else if (event.key === 'Escape') {
      setResults([])
      setSearched(false)
      setMessage('')
      setActiveIndex(-1)
    }
  }

  return (
    <section className="card search-card" aria-labelledby={`${inputId}-title`}>
      <h2 className="card-title" id={`${inputId}-title`}>Ticker search</h2>
      <div className="search-container">
        <label className="sr-only" htmlFor={inputId}>Search by company name or ticker symbol</label>
        <input
          id={inputId}
          type="search"
          className="search-input"
          placeholder="Try AAPL or Microsoft"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value.toUpperCase())
            setResults([])
            setSearched(false)
            setMessage('')
            setActiveIndex(-1)
          }}
          onKeyDown={handleKeyDown}
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-expanded={isExpanded}
          aria-activedescendant={activeIndex >= 0 && isExpanded ? `${listboxId}-option-${activeIndex}` : undefined}
          aria-describedby={statusId}
          autoComplete="off"
          spellCheck="false"
        />

        <div id={statusId} className="search-status" aria-live="polite">
          {loading ? 'Searching…' : message}
        </div>

        {isExpanded && (
          <ul id={listboxId} className="search-results" role="listbox" aria-label="Ticker results">
            {results.map((stock, index) => (
              <li key={`${stock.symbol}-${stock.exchange || index}`} role="presentation">
                <button
                  id={`${listboxId}-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={activeIndex === index}
                  className={`search-result-item ${activeIndex === index ? 'active' : ''}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectStock(stock)}
                >
                  <span className="symbol">{stock.symbol}</span>
                  <span className="name">{stock.name || stock.symbol}</span>
                  {stock.exchange && <span className="exchange">{stock.exchange}</span>}
                </button>
              </li>
            ))}

            {showManualEntry && (
              <li role="presentation">
                <button
                  id={`${listboxId}-option-${results.length}`}
                  type="button"
                  role="option"
                  aria-selected={activeIndex === results.length}
                  className={`search-result-item manual-entry ${activeIndex === results.length ? 'active' : ''}`}
                  onMouseEnter={() => setActiveIndex(results.length)}
                  onClick={selectManualEntry}
                >
                  <span className="symbol">Use {normalizedQuery}</span>
                  <span className="name">Continue with this ticker directly</span>
                </button>
              </li>
            )}
          </ul>
        )}
      </div>
    </section>
  )
}

export default TickerSearch
