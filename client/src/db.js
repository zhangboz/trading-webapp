import Dexie from 'dexie'

/**
 * IndexedDB database for trading app
 * Persists price history and ticker metadata across sessions
 */
const db = new Dexie('TradingAppDB')
export const PRICE_CACHE_VERSION = 3

db.version(1).stores({
  // Price history: symbol + date as compound key for fast lookups
  prices: '++id, symbol, date, [symbol+date]',
  
  // Ticker metadata (cached from backend)
  tickers: 'symbol, name, exchange',
  
  // Metadata about cached data (when fetched, date ranges)
  cacheMeta: 'symbol, fetchedAt, dateStart, dateEnd'
})

export default db

/**
 * Helper functions for price data
 */
export const priceCache = {
  /**
   * Get all prices for a symbol within a date range
   */
  async getPrices(symbol, fromDate, toDate) {
    return await db.prices
      .where('[symbol+date]')
      .between([symbol, fromDate], [symbol, toDate], true, true)
      .toArray()
  },

  /**
   * Get the latest cached price for a symbol (on or before a date)
   */
  async getLatestPrice(symbol, date) {
    return await db.prices
      .where('[symbol+date]')
      .between([symbol, '0000-00-00'], [symbol, date], true, true)
      .reverse()
      .first()
  },

  /**
   * Bulk insert prices (ignores duplicates via date+symbol unique constraint)
   */
  async savePrices(symbol, prices) {
    const existingRecords = await db.prices.where('symbol').equals(symbol).toArray()
    const existingIds = new Map(existingRecords.map(record => [record.date, record.id]))
    const records = prices.map(p => ({
      ...(existingIds.has(p.date) ? { id: existingIds.get(p.date) } : {}),
      symbol,
      date: p.date,
      open: p.open,
      high: p.high,
      low: p.low,
      close: p.close,
      volume: p.volume,
      source: p.source
    }))
    
    // Use bulkPut to handle duplicates gracefully
    await db.prices.bulkPut(records)
    
    // Update cache metadata
    if (prices.length > 0) {
      const savedRecords = await db.prices.where('symbol').equals(symbol).toArray()
      const dates = savedRecords.map(record => record.date).sort()
      await db.cacheMeta.put({
        symbol,
        version: PRICE_CACHE_VERSION,
        fetchedAt: Date.now(),
        dateStart: dates[0],
        dateEnd: dates.at(-1),
        count: savedRecords.length
      })
    }
  },

  /**
   * Get cache metadata for a symbol
   */
  async getCacheMeta(symbol) {
    return await db.cacheMeta.get(symbol)
  },

  /**
   * Clear all cached data
   */
  async clearAll() {
    await db.prices.clear()
    await db.cacheMeta.clear()
  }
}

/**
 * Helper functions for ticker metadata
 */
export const tickerCache = {
  /**
   * Get all cached tickers
   */
  async getAll() {
    return await db.tickers.toArray()
  },

  /**
   * Save tickers to cache
   */
  async saveAll(tickers) {
    await db.tickers.bulkPut(tickers)
  },

  /**
   * Check if tickers are cached
   */
  async hasCache() {
    const count = await db.tickers.count()
    return count > 0
  },

  /**
   * Clear ticker cache
   */
  async clear() {
    await db.tickers.clear()
  }
}
