import { useCallback, useEffect, useState } from 'react'
import { cancelOrder as cancelServerOrder, getOrders } from '../services/api'

export function useOrders() {
  const [orders, setOrders] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [cancellingId, setCancellingId] = useState(null)

  const refresh = useCallback(async () => {
    try {
      setError(null)
      const records = await getOrders('pending')
      setOrders(records)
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

  const cancelOrder = useCallback(async orderId => {
    setCancellingId(orderId)
    try {
      await cancelServerOrder(orderId)
      await refresh()
    } finally {
      setCancellingId(null)
    }
  }, [refresh])

  return {
    orders,
    loading,
    error,
    cancellingId,
    refresh,
    cancelOrder,
    getPendingOrders: () => orders
  }
}

export default useOrders
