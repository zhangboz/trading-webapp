/**
 * API client for backend communication
 */

const API_BASE = '/api'

/**
 * Fetch portfolio state from server
 * @returns {Promise<{cash: number, positions: object, orders: array, transactions: array}>}
 */
export async function getPortfolio() {
  try {
    const response = await fetch(`${API_BASE}/portfolio`)
    if (!response.ok) {
      throw new Error(`Failed to fetch portfolio: ${response.status}`)
    }
    const data = await response.json()
    
    // Transform backend format to frontend format
    const positions = {}
    if (data.positions && Array.isArray(data.positions)) {
      data.positions.forEach(pos => {
        positions[pos.symbol] = {
          quantity: pos.quantity,
          averageCost: pos.average_cost
        }
      })
    }
    
    return {
      cash: data.cash_balance || 10000,
      positions,
      createdAt: data.created_at,
      resetAt: data.reset_at
    }
  } catch (error) {
    console.error('[API] getPortfolio error:', error)
    throw error
  }
}

/**
 * Sync a trade with the server
 * @param {object} order - Order details
 * @param {string} order.symbol - Stock symbol
 * @param {string} order.side - 'buy' or 'sell'
 * @param {string} order.type - 'market', 'limit', or 'stop'
 * @param {number} order.quantity - Number of shares
 * @param {number} order.price - Price per share
 * @returns {Promise<object>} - Server response
 */
export async function postOrder(order) {
  try {
    const response = await fetch(`${API_BASE}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        symbol: order.symbol,
        side: order.side,
        type: order.type || 'market',
        quantity: order.quantity,
        price: order.price
      })
    })
    
    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      throw new Error(error.error || `Order failed: ${response.status}`)
    }
    
    return await response.json()
  } catch (error) {
    console.error('[API] postOrder error:', error)
    throw error
  }
}

/**
 * Fetch pending orders from server
 * @returns {Promise<array>}
 */
export async function getOrders() {
  try {
    const response = await fetch(`${API_BASE}/orders?status=pending`)
    if (!response.ok) {
      throw new Error(`Failed to fetch orders: ${response.status}`)
    }
    const data = await response.json()
    return data.orders || []
  } catch (error) {
    console.error('[API] getOrders error:', error)
    throw error
  }
}

/**
 * Fetch transaction history from server
 * @returns {Promise<array>}
 */
export async function getTransactions() {
  try {
    const response = await fetch(`${API_BASE}/transactions`)
    if (!response.ok) {
      throw new Error(`Failed to fetch transactions: ${response.status}`)
    }
    const data = await response.json()
    return data.transactions || []
  } catch (error) {
    console.error('[API] getTransactions error:', error)
    throw error
  }
}
