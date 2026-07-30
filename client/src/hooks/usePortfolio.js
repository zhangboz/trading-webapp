import { useCallback, useEffect, useMemo, useState } from 'react'
import { getPortfolio, resetPortfolio } from '../services/api'

const EMPTY_PORTFOLIO = { cash: 0, positions: {} }

/**
 * Server-backed portfolio state.
 *
 * The browser never executes a trade itself.  It only applies snapshots
 * returned by successful API calls, preventing optimistic state from drifting
 * away from the database after a rejected order.
 */
export function usePortfolio() {
  const [portfolio, setPortfolio] = useState(EMPTY_PORTFOLIO)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const applySnapshot = useCallback(snapshot => {
    if (!snapshot) return
    setPortfolio({
      cash: Number(snapshot.cash ?? 0),
      positions: snapshot.positions || {}
    })
  }, [])

  const refresh = useCallback(async () => {
    try {
      setError(null)
      const snapshot = await getPortfolio()
      applySnapshot(snapshot)
      return snapshot
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    } finally {
      setLoading(false)
    }
  }, [applySnapshot])

  useEffect(() => {
    refresh().catch(() => {})
  }, [refresh])

  const reset = useCallback(async () => {
    const result = await resetPortfolio()
    applySnapshot(result.portfolio)
    return result
  }, [applySnapshot])

  const positionsArray = useMemo(() => (
    Object.entries(portfolio.positions).map(([symbol, data]) => ({
      symbol,
      quantity: Number(data.quantity),
      averageCost: Number(data.averageCost)
    }))
  ), [portfolio.positions])

  const getPosition = useCallback(symbol => (
    portfolio.positions[symbol] || null
  ), [portfolio.positions])

  const getSharesOwned = useCallback(symbol => (
    Number(portfolio.positions[symbol]?.quantity || 0)
  ), [portfolio.positions])

  const calculateTotalValue = useCallback(prices => {
    const positionsValue = Object.entries(portfolio.positions).reduce((total, [symbol, position]) => {
      const marketPrice = Number(prices[symbol])
      const fallback = Number(position.averageCost)
      const price = Number.isFinite(marketPrice) && marketPrice > 0 ? marketPrice : fallback
      return total + (Number(position.quantity) * price)
    }, 0)

    return portfolio.cash + positionsValue
  }, [portfolio])

  return {
    cash: portfolio.cash,
    positions: portfolio.positions,
    positionsArray,
    loading,
    error,
    syncedWithServer: !loading && !error,
    applySnapshot,
    refresh,
    reset,
    getPosition,
    getSharesOwned,
    calculateTotalValue
  }
}

export default usePortfolio
