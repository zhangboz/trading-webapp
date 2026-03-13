import { useState, useCallback, useEffect } from 'react'

const STORAGE_KEY = 'pending_orders'

/**
 * In-memory pending orders (limit/stop orders)
 * Persists in SessionStorage (survives refresh, cleared on tab close)
 */
export function useOrders() {
  // Load from SessionStorage
  const loadState = () => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY)
      if (saved) {
        return JSON.parse(saved)
      }
    } catch (e) {
      console.error('Failed to load orders:', e)
    }
    return []
  }

  const [orders, setOrders] = useState(loadState)

  // Persist to SessionStorage
  useEffect(() => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(orders))
  }, [orders])

  /**
   * Add a pending order
   */
  const addOrder = useCallback((order) => {
    const record = {
      id: Date.now(),
      ...order,
      status: 'pending',
      createdAt: new Date().toISOString()
    }
    setOrders(prev => [...prev, record])
    return record
  }, [])

  /**
   * Cancel an order
   */
  const cancelOrder = useCallback((orderId) => {
    setOrders(prev => prev.filter(o => o.id !== orderId))
  }, [])

  /**
   * Execute an order and remove from pending
   */
  const executeOrder = useCallback((orderId) => {
    const order = orders.find(o => o.id === orderId)
    if (!order) return null

    // Remove from pending
    setOrders(prev => prev.filter(o => o.id !== orderId))

    return order
  }, [orders])

  /**
   * Check all pending orders against current prices
   * Should be called during TimeMachine playback
   */
  const checkOrders = useCallback((symbol, price) => {
    const triggeredOrders = orders.filter(order => {
      if (order.symbol !== symbol) return false
      if (order.status !== 'pending') return false

      // Limit buy: price drops to or below limit price
      if (order.type === 'limit' && order.side === 'buy') {
        return price <= order.price
      }
      // Limit sell: price rises to or above limit price
      if (order.type === 'limit' && order.side === 'sell') {
        return price >= order.price
      }
      // Stop buy: price rises to or above stop price
      if (order.type === 'stop' && order.side === 'buy') {
        return price >= order.price
      }
      // Stop sell: price drops to or below stop price
      if (order.type === 'stop' && order.side === 'sell') {
        return price <= order.price
      }

      return false
    })

    return triggeredOrders
  }, [orders])

  /**
   * Get all pending orders
   */
  const getPendingOrders = useCallback(() => {
    return orders.filter(o => o.status === 'pending')
  }, [orders])

  /**
   * Clear all orders
   */
  const clearAll = useCallback(() => {
    setOrders([])
    sessionStorage.removeItem(STORAGE_KEY)
  }, [])

  return {
    orders,
    addOrder,
    cancelOrder,
    executeOrder,
    checkOrders,
    getPendingOrders,
    clearAll
  }
}

export default useOrders
