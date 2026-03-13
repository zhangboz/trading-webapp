import { useState, useCallback, useRef } from 'react'
import db, { priceCache } from '../db'

const API_BASE = '/api'

// Module-level cache for in-flight requests to prevent duplicates
const inflightRequests = new Map()

/**
 * Hook for managing price data with IndexedDB caching
 * 
 * - Checks IndexedDB cache first
 * - Fetches from server if cache miss or stale
 * - Stores fetched data in IndexedDB
 */
export function usePriceCache() {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [prefetchProgress, setPrefetchProgress] = useState(null)
  
  // Track if we're currently loading
  const loadingRef = useRef(false)

  /**
   * Get price history for a symbol
   * Returns from cache if available and fresh, otherwise fetches from server
   */
  const getPrices = useCallback(async (symbol, fromDate, toDate) => {
    // Create a cache key for this request
    const cacheKey = `${symbol}-${fromDate}-${toDate}`
    
    // Check if request is already in flight
    if (inflightRequests.has(cacheKey)) {
      return inflightRequests.get(cacheKey)
    }

    const requestPromise = (async () => {
      try {
        // Check cache metadata
        const meta = await priceCache.getCacheMeta(symbol)
        const now = Date.now()
        const CACHE_TTL = 24 * 60 * 60 * 1000 // 24 hours

        // If cache exists and covers the date range and isn't stale, use it
        if (meta && 
            (now - meta.fetchedAt) < CACHE_TTL &&
            meta.dateStart <= fromDate &&
            meta.dateEnd >= toDate) {
          console.log(`[Cache] Using cached data for ${symbol} (${meta.dateStart} to ${meta.dateEnd})`)
          const prices = await priceCache.getPrices(symbol, fromDate, toDate)
          return { data: prices, source: 'cache', dateRange: { start: meta.dateStart, end: meta.dateEnd } }
        }

        // Fetch from server
        console.log(`[Cache] Fetching ${symbol} from server (${fromDate} to ${toDate})`)
        const res = await fetch(`${API_BASE}/stocks/${symbol}/history?from=${fromDate}&to=${toDate}`)
        
        if (!res.ok) {
          const errData = await res.json()
          throw new Error(errData.error || 'Failed to fetch stock data')
        }

        const data = await res.json()
        
        // Save to IndexedDB
        if (data.data && data.data.length > 0) {
          await priceCache.savePrices(symbol, data.data)
          console.log(`[Cache] Saved ${data.data.length} prices for ${symbol}`)
        }

        return { 
          data: data.data, 
          source: 'server',
          dateRange: data.dateRange
        }
      } finally {
        // Remove from in-flight map when done
        inflightRequests.delete(cacheKey)
      }
    })()

    inflightRequests.set(cacheKey, requestPromise)
    return requestPromise
  }, [])

  /**
   * Get price for a specific date (or latest before that date)
   */
  const getPriceAt = useCallback(async (symbol, date) => {
    const price = await priceCache.getLatestPrice(symbol, date)
    return price
  }, [])

  /**
   * Prefetch prices for multiple symbols
   * Fetches data from [startYear-1, today] for backtesting
   * Only fetches symbols that aren't already cached for the required date range
   */
  const prefetchForBacktesting = useCallback(async (symbols, targetDate) => {
    if (loadingRef.current) return
    loadingRef.current = true
    
    const target = new Date(targetDate)
    const targetYear = target.getFullYear()
    
    // Start from target year - 1 to ensure we have enough historical data
    const startDate = new Date(targetYear - 1, 0, 1).toISOString().split('T')[0]
    const endDate = new Date().toISOString().split('T')[0]
    
    // Check which symbols need fetching (not cached or cache doesn't cover date range)
    const symbolsToFetch = []
    for (const symbol of symbols) {
      const meta = await priceCache.getCacheMeta(symbol)
      if (!meta || meta.dateStart > startDate || meta.dateEnd < endDate) {
        symbolsToFetch.push(symbol)
      } else {
        console.log(`[Cache] ${symbol} already cached (${meta.dateStart} to ${meta.dateEnd})`)
      }
    }
    
    if (symbolsToFetch.length === 0) {
      console.log(`[Cache] All ${symbols.length} symbols already cached`)
      loadingRef.current = false
      return {}
    }
    
    console.log(`[Cache] Prefetching ${symbolsToFetch.length}/${symbols.length} symbols from ${startDate} to ${endDate}`)
    
    const results = {}
    const total = symbolsToFetch.length
    let completed = 0
    let failed = 0
    
    setPrefetchProgress({ total, completed, failed, current: null })
    
    for (const symbol of symbolsToFetch) {
      try {
        setPrefetchProgress(prev => ({ ...prev, current: symbol }))
        results[symbol] = await getPrices(symbol, startDate, endDate)
        completed++
      } catch (err) {
        console.error(`Failed to prefetch ${symbol}:`, err)
        results[symbol] = { error: err.message }
        failed++
      }
      
      setPrefetchProgress({ total, completed, failed, current: symbol })
    }
    
    console.log(`[Cache] Prefetch complete: ${completed}/${total} symbols, ${failed} failed`)
    setPrefetchProgress(null)
    loadingRef.current = false
    
    return results
  }, [getPrices])

  /**
   * Fetch data for a single stock when selected via Ticker Search
   * Uses TimeMachine's current display date to determine date range
   */
  const fetchForSelection = useCallback(async (symbol, timemachineDate) => {
    const target = new Date(timemachineDate)
    const targetYear = target.getFullYear()
    
    // Start from target year - 1 to ensure we have enough historical data
    const startDate = new Date(targetYear - 1, 0, 1).toISOString().split('T')[0]
    const endDate = new Date().toISOString().split('T')[0]
    
    // Check if already cached
    const meta = await priceCache.getCacheMeta(symbol)
    if (meta && meta.dateStart <= startDate && meta.dateEnd >= endDate) {
      console.log(`[Cache] ${symbol} already cached (${meta.dateStart} to ${meta.dateEnd})`)
      return { cached: true }
    }
    
    console.log(`[Cache] Fetching newly selected stock ${symbol} (${startDate} to ${endDate})`)
    
    try {
      const result = await getPrices(symbol, startDate, endDate)
      return { cached: false, ...result }
    } catch (err) {
      console.error(`Failed to fetch ${symbol}:`, err)
      throw err
    }
  }, [getPrices])

  /**
   * Prefetch prices for multiple symbols (legacy method)
   */
  const prefetchPrices = useCallback(async (symbols, fromDate, toDate) => {
    const results = {}
    for (const symbol of symbols) {
      try {
        results[symbol] = await getPrices(symbol, fromDate, toDate)
      } catch (err) {
        console.error(`Failed to prefetch ${symbol}:`, err)
        results[symbol] = { error: err.message }
      }
    }
    return results
  }, [getPrices])

  /**
   * Clear all cached data
   */
  const clearCache = useCallback(async () => {
    await priceCache.clearAll()
    console.log('[Cache] Cleared all cached data')
  }, [])

  /**
   * Get cache status for a symbol
   */
  const getCacheStatus = useCallback(async (symbol) => {
    return await priceCache.getCacheMeta(symbol)
  }, [])

  return {
    getPrices,
    getPriceAt,
    prefetchPrices,
    prefetchForBacktesting,
    fetchForSelection,
    clearCache,
    getCacheStatus,
    loading,
    error,
    prefetchProgress
  }
}

export default usePriceCache
