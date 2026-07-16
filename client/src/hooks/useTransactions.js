import { useCallback, useEffect, useMemo, useState } from 'react'
import { getTransactions } from '../services/api'

export function useTransactions() {
  const [transactions, setTransactions] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const refresh = useCallback(async () => {
    try {
      setError(null)
      const records = await getTransactions()
      setTransactions(records)
      return records
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh().catch(() => {})
  }, [refresh])

  const getFilteredTransactions = useCallback((filters = {}) => {
    let result = transactions
    if (filters.symbol) result = result.filter(item => item.symbol === filters.symbol)
    if (filters.side) result = result.filter(item => item.side === filters.side)
    if (filters.limit) result = result.slice(0, filters.limit)
    return result
  }, [transactions])

  const stats = useMemo(() => ({
    totalTrades: transactions.length,
    buyCount: transactions.filter(item => item.side === 'buy').length,
    sellCount: transactions.filter(item => item.side === 'sell').length,
    totalFees: transactions.reduce((sum, item) => sum + Number(item.fee || 0), 0),
    totalVolume: transactions.reduce((sum, item) => sum + (Number(item.quantity) * Number(item.price)), 0)
  }), [transactions])

  return {
    transactions,
    loading,
    error,
    refresh,
    getTransactions: getFilteredTransactions,
    getStats: () => stats
  }
}

export default useTransactions
