import { useState, useCallback, useEffect } from 'react'

const STORAGE_KEY = 'transactions_log'

/**
 * In-memory transaction log
 * Persists in SessionStorage (survives refresh, cleared on tab close)
 */
export function useTransactions() {
  // Load from SessionStorage
  const loadState = () => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY)
      if (saved) {
        return JSON.parse(saved)
      }
    } catch (e) {
      console.error('Failed to load transactions:', e)
    }
    return []
  }

  const [transactions, setTransactions] = useState(loadState)

  // Persist to SessionStorage
  useEffect(() => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(transactions))
  }, [transactions])

  /**
   * Add a new transaction
   */
  const addTransaction = useCallback((transaction) => {
    const record = {
      id: Date.now(),
      ...transaction,
      timestamp: transaction.timestamp || new Date().toISOString()
    }
    setTransactions(prev => [record, ...prev])
    return record
  }, [])

  /**
   * Get all transactions, optionally filtered
   */
  const getTransactions = useCallback((filters = {}) => {
    let result = transactions

    if (filters.symbol) {
      result = result.filter(t => t.symbol === filters.symbol)
    }
    if (filters.side) {
      result = result.filter(t => t.side === filters.side)
    }
    if (filters.limit) {
      result = result.slice(0, filters.limit)
    }

    return result
  }, [transactions])

  /**
   * Clear all transactions
   */
  const clear = useCallback(() => {
    setTransactions([])
    sessionStorage.removeItem(STORAGE_KEY)
  }, [])

  /**
   * Get summary stats
   */
  const getStats = useCallback(() => {
    const buyCount = transactions.filter(t => t.side === 'buy').length
    const sellCount = transactions.filter(t => t.side === 'sell').length
    const totalFees = transactions.reduce((sum, t) => sum + (t.fee || 0), 0)
    const totalVolume = transactions.reduce((sum, t) => sum + (t.quantity * t.price), 0)

    return {
      totalTrades: transactions.length,
      buyCount,
      sellCount,
      totalFees,
      totalVolume
    }
  }, [transactions])

  return {
    transactions,
    addTransaction,
    getTransactions,
    clear,
    getStats
  }
}

export default useTransactions
