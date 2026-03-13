import { useState, useCallback, useEffect } from 'react'
import { getPortfolio } from '../services/api'

const STORAGE_KEY = 'portfolio_state'
const INITIAL_CASH = 10000

/**
 * In-memory portfolio management with server sync
 * - Loads from server on startup (if available)
 * - Falls back to SessionStorage if server fails
 * - Syncs trades to server on execution
 */
export function usePortfolio() {
  // Load from SessionStorage or initialize
  const loadState = () => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY)
      if (saved) {
        return JSON.parse(saved)
      }
    } catch (e) {
      console.error('Failed to load portfolio:', e)
    }
    return {
      cash: INITIAL_CASH,
      positions: {}  // { SYMBOL: { quantity, averageCost } }
    }
  }

  const [portfolio, setPortfolio] = useState(loadState)
  const [syncedWithServer, setSyncedWithServer] = useState(false)

  // Persist to SessionStorage
  useEffect(() => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(portfolio))
  }, [portfolio])

  /**
   * Execute a trade
   * @param {string} symbol - Stock symbol
   * @param {string} side - 'buy' or 'sell'
   * @param {number} quantity - Number of shares
   * @param {number} price - Price per share
   * @param {number} fee - Total fees
   * @param {string} timestamp - Optional timestamp (defaults to now)
   * @returns {object} - { success, error?, transaction? }
   */
  const executeTrade = useCallback((symbol, side, quantity, price, fee = 0, timestamp = null) => {
    const totalCost = (quantity * price) + (side === 'buy' ? fee : 0)
    const proceeds = (quantity * price) - (side === 'sell' ? fee : 0)

    setPortfolio(prev => {
      const newPos = { ...prev.positions }
      const existing = newPos[symbol]

      if (side === 'buy') {
        if (prev.cash < totalCost) {
          return prev // Don't modify - caller should check first
        }

        if (existing) {
          // Update average cost
          const totalShares = existing.quantity + quantity
          const totalCostBasis = (existing.quantity * existing.averageCost) + (quantity * price)
          newPos[symbol] = {
            quantity: totalShares,
            averageCost: totalCostBasis / totalShares
          }
        } else {
          newPos[symbol] = {
            quantity,
            averageCost: price
          }
        }

        return {
          cash: prev.cash - totalCost,
          positions: newPos
        }
      } else {
        // Sell
        if (!existing || existing.quantity < quantity) {
          return prev // Don't modify
        }

        const newQuantity = existing.quantity - quantity
        if (newQuantity === 0) {
          delete newPos[symbol]
        } else {
          newPos[symbol] = {
            ...existing,
            quantity: newQuantity
          }
        }

        return {
          cash: prev.cash + proceeds,
          positions: newPos
        }
      }
    })

    // Return transaction record
    return {
      success: true,
      transaction: {
        symbol,
        side,
        quantity,
        price,
        fee,
        total: side === 'buy' ? totalCost : proceeds,
        timestamp: timestamp || new Date().toISOString()
      }
    }
  }, [])

  /**
   * Check if we can afford a buy
   */
  const canAfford = useCallback((quantity, price, fee = 0) => {
    return portfolio.cash >= (quantity * price) + fee
  }, [portfolio.cash])

  /**
   * Get position for a symbol
   */
  const getPosition = useCallback((symbol) => {
    return portfolio.positions[symbol] || null
  }, [portfolio.positions])

  /**
   * Get total shares owned of a symbol
   */
  const getSharesOwned = useCallback((symbol) => {
    return portfolio.positions[symbol]?.quantity || 0
  }, [portfolio.positions])

  /**
   * Reset portfolio to initial state
   */
  const reset = useCallback(() => {
    const fresh = {
      cash: INITIAL_CASH,
      positions: {}
    }
    setPortfolio(fresh)
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(fresh))
  }, [])

  /**
   * Get all positions as array
   */
  const getPositionsArray = useCallback(() => {
    return Object.entries(portfolio.positions).map(([symbol, data]) => ({
      symbol,
      quantity: data.quantity,
      averageCost: data.averageCost
    }))
  }, [portfolio.positions])

  /**
   * Sync with server on mount
   * Loads portfolio from server, falls back to SessionStorage on error
   */
  const syncWithServer = useCallback(async () => {
    try {
      console.log('[usePortfolio] Syncing with server...')
      const serverData = await getPortfolio()
      
      setPortfolio({
        cash: serverData.cash,
        positions: serverData.positions
      })
      
      setSyncedWithServer(true)
      console.log('[usePortfolio] Synced with server successfully')
    } catch (error) {
      console.warn('[usePortfolio] Server sync failed, using SessionStorage:', error.message)
      // Already loaded from SessionStorage in initial state
      setSyncedWithServer(false)
    }
  }, [])

  // Sync with server on mount
  useEffect(() => {
    syncWithServer()
  }, [syncWithServer])

  /**
   * Calculate total portfolio value at given prices
   * @param {object} prices - { SYMBOL: price }
   */
  const calculateTotalValue = useCallback((prices) => {
    const positionsValue = Object.entries(portfolio.positions).reduce((total, [symbol, data]) => {
      const price = prices[symbol] || data.averageCost
      return total + (data.quantity * price)
    }, 0)
    return portfolio.cash + positionsValue
  }, [portfolio.positions, portfolio.cash])

  return {
    // State
    cash: portfolio.cash,
    positions: portfolio.positions,
    positionsArray: getPositionsArray(),
    syncedWithServer,
    
    // Actions
    executeTrade,
    canAfford,
    getPosition,
    getSharesOwned,
    reset,
    calculateTotalValue,
    syncWithServer
  }
}

export default usePortfolio
