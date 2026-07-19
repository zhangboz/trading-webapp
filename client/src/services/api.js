/**
 * Small API client for the trading server.
 *
 * The server is the source of truth for every portfolio mutation.  Keeping
 * response parsing and error handling here makes it much harder for the UI to
 * accidentally treat a rejected request as a successful trade.
 */

const API_BASE = '/api'

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers
    }
  })

  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    const apiError = payload.error
    const error = new Error(
      (apiError && typeof apiError === 'object' ? apiError.message : apiError)
        || `Request failed (${response.status})`
    )
    error.status = response.status
    error.code = apiError && typeof apiError === 'object' ? apiError.code : null
    error.details = apiError && typeof apiError === 'object' ? apiError.details : payload.details
    throw error
  }

  return payload
}

function normalizePortfolio(data = {}) {
  const raw = data.portfolio || data
  const positions = {}

  if (Array.isArray(raw.positions)) {
    raw.positions.forEach(position => {
      positions[position.symbol] = {
        quantity: Number(position.quantity),
        averageCost: Number(position.average_cost ?? position.averageCost)
      }
    })
  } else if (raw.positions && typeof raw.positions === 'object') {
    Object.assign(positions, raw.positions)
  }

  return {
    cash: Number(raw.cash_balance ?? raw.cash ?? 0),
    positions,
    createdAt: raw.created_at ?? raw.createdAt ?? null,
    resetAt: raw.reset_at ?? raw.resetAt ?? null
  }
}

export async function getPortfolio() {
  return normalizePortfolio(await request('/portfolio'))
}

export async function resetPortfolio() {
  const data = await request('/portfolio/reset', { method: 'POST' })
  return { ...data, portfolio: normalizePortfolio(data) }
}

export async function postOrder(order) {
  const data = await request('/orders', {
    method: 'POST',
    body: JSON.stringify({
      symbol: order.symbol,
      side: order.side,
      type: order.type || 'market',
      quantity: order.quantity,
      ...(order.type !== 'market' ? { price: order.price } : {})
    })
  })

  return {
    ...data,
    portfolio: data.portfolio ? normalizePortfolio(data.portfolio) : null
  }
}

export async function getOrders(status = 'pending') {
  const suffix = status ? `?status=${encodeURIComponent(status)}` : ''
  const data = await request(`/orders${suffix}`)
  return data.orders || []
}

export async function cancelOrder(orderId) {
  return request(`/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' })
}

export async function getTransactions() {
  const data = await request('/transactions')
  return data.transactions || []
}

export async function getQuote(symbol) {
  return request(`/stocks/${encodeURIComponent(symbol)}/quote`)
}

export async function getTimeMachineStatus() {
  return request('/timemachine/status')
}

export async function setTimeMachine({ mode, datetime }) {
  return request('/timemachine/set', {
    method: 'POST',
    body: JSON.stringify({ mode, ...(datetime ? { datetime } : {}) })
  })
}

export async function setTimeMachineSpeed(value, unit) {
  return request('/timemachine/speed', {
    method: 'POST',
    body: JSON.stringify({ value, unit })
  })
}

export async function pauseTimeMachine() {
  return request('/timemachine/pause', { method: 'POST' })
}

export async function resumeTimeMachine() {
  return request('/timemachine/resume', { method: 'POST' })
}

export async function tickTimeMachine() {
  return request('/timemachine/tick', { method: 'POST' })
}

export async function createBacktest(input) {
  const response = await request('/backtests', {
    method: 'POST',
    body: JSON.stringify(input)
  })
  return response.data.run
}

export async function getBacktest(runId) {
  const response = await request(`/backtests/${encodeURIComponent(runId)}`)
  return response.data.run
}

export async function listBacktests(limit = 20) {
  const response = await request(`/backtests?limit=${encodeURIComponent(limit)}`)
  return response.data.runs
}

export async function getBacktestReport(runId) {
  const response = await request(`/backtests/${encodeURIComponent(runId)}/report`)
  return response.data.report
}

export async function validateStrategySource(source) {
  const response = await request('/strategies/validate', {
    method: 'POST',
    body: JSON.stringify({ source })
  })
  return response.data.compilation
}

export async function saveStrategySource(source) {
  const response = await request('/strategies', {
    method: 'POST',
    body: JSON.stringify({ source })
  })
  return response.data
}

export async function listStrategies() {
  const response = await request('/strategies')
  return response.data.strategies
}

export async function getStrategy(strategyId) {
  const response = await request(`/strategies/${encodeURIComponent(strategyId)}`)
  return response.data.strategy
}

export async function getStrategyVersion(strategyId, version) {
  const response = await request(`/strategies/${encodeURIComponent(strategyId)}/versions/${encodeURIComponent(version)}`)
  return response.data.strategy
}

export async function runSavedStrategy(strategyId, version, input) {
  const response = await request(`/strategies/${encodeURIComponent(strategyId)}/versions/${encodeURIComponent(version)}/backtests`, {
    method: 'POST',
    body: JSON.stringify(input)
  })
  return response.data.run
}

export async function reproduceBacktest(runId) {
  const response = await request(`/backtests/${encodeURIComponent(runId)}/reproduce`, { method: 'POST' })
  return response.data.run
}

export async function previewExperiment(input) {
  const response = await request('/experiments/preview', { method: 'POST', body: JSON.stringify(input) })
  return response.data
}

export async function createExperiment(input) {
  const response = await request('/experiments', { method: 'POST', body: JSON.stringify(input) })
  return response.data.experiment
}

export async function listExperiments(limit = 30) {
  const response = await request(`/experiments?limit=${encodeURIComponent(limit)}`)
  return response.data.experiments
}

export async function getExperiment(experimentId) {
  const response = await request(`/experiments/${encodeURIComponent(experimentId)}`)
  return response.data.experiment
}

export async function getExperimentStatus(experimentId) {
  const response = await request(`/experiments/${encodeURIComponent(experimentId)}/status`)
  return response.data.experiment
}

export async function listExperimentEvaluations(experimentId, { page = 1, limit = 25, role = '', fold = '' } = {}) {
  const query = new URLSearchParams({ page: String(page), limit: String(limit) })
  if (role) query.set('role', role)
  if (fold) query.set('fold', String(fold))
  const response = await request(`/experiments/${encodeURIComponent(experimentId)}/evaluations?${query}`)
  return response.data.page
}

export async function cancelExperiment(experimentId) {
  const response = await request(`/experiments/${encodeURIComponent(experimentId)}/cancel`, { method: 'POST' })
  return response.data.experiment
}

export async function getExperimentReport(experimentId) {
  const response = await request(`/experiments/${encodeURIComponent(experimentId)}/report`)
  return response.data.report
}

export async function getStrategyCapabilities() {
  const response = await request('/strategy-language/capabilities')
  return response.data.capabilities
}

export { normalizePortfolio }
