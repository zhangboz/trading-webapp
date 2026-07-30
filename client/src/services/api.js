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

export async function runPortfolioBacktest(input) {
  const response = await request('/portfolio-backtests', {
    method: 'POST',
    body: JSON.stringify(input)
  })
  return response.data.run
}

export async function listPortfolioBacktests(limit = 20) {
  const response = await request(`/portfolio-backtests?limit=${encodeURIComponent(limit)}`)
  return response.data.runs
}

export async function getPortfolioBacktest(runId) {
  const response = await request(`/portfolio-backtests/${encodeURIComponent(runId)}`)
  return response.data.run
}

export async function reproducePortfolioBacktest(runId) {
  const response = await request(`/portfolio-backtests/${encodeURIComponent(runId)}/reproduce`, { method: 'POST' })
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

export async function getMarketDataProviderCapabilities() {
  const response = await request('/market-data/providers')
  return response.data.capabilities
}

export async function previewDataset(providerId, input) {
  const response = await request('/datasets/preview', {
    method: 'POST',
    body: JSON.stringify({ providerId, ...input })
  })
  return response.data.preview
}

export async function importDatasetPreview(previewId, name) {
  const response = await request('/datasets/import', {
    method: 'POST',
    body: JSON.stringify({ previewId, name })
  })
  return response.data.dataset
}

export async function listDatasets(filters = {}) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) if (value != null && value !== '') query.set(key, String(value))
  const response = await request(`/datasets${query.size ? `?${query}` : ''}`)
  return response.data.datasets
}

export async function getDataset(datasetId, { revisions = false } = {}) {
  const response = await request(`/datasets/${encodeURIComponent(datasetId)}${revisions ? '?revisions=full' : ''}`)
  return response.data.dataset
}

export async function getDatasetQuality(datasetId, revisionId = '') {
  const query = revisionId ? `?revisionId=${encodeURIComponent(revisionId)}` : ''
  const response = await request(`/datasets/${encodeURIComponent(datasetId)}/quality${query}`)
  return response.data.quality
}

export async function listDatasetSnapshots(datasetId) {
  const response = await request(`/datasets/${encodeURIComponent(datasetId)}/snapshots`)
  return response.data.snapshots
}

export async function createDatasetSnapshot(datasetId) {
  const response = await request(`/datasets/${encodeURIComponent(datasetId)}/snapshots`, { method: 'POST' })
  return response.data
}

export async function verifyDatasetSnapshot(datasetId, snapshotId) {
  const response = await request(`/datasets/${encodeURIComponent(datasetId)}/snapshots/${encodeURIComponent(snapshotId)}/verify`, { method: 'POST' })
  return response.data.verification
}

export async function previewDatasetRefresh(datasetId, input) {
  const response = await request(`/datasets/${encodeURIComponent(datasetId)}/refresh/preview`, {
    method: 'POST',
    body: JSON.stringify(input)
  })
  return response.data.preview
}

export async function persistDatasetRefresh(datasetId, previewId, name) {
  const response = await request(`/datasets/${encodeURIComponent(datasetId)}/refresh`, {
    method: 'POST',
    body: JSON.stringify({ previewId, name })
  })
  return response.data.dataset
}

export async function getTiingoStatus() {
  const response = await request('/tiingo/status')
  return response.data.status
}

export async function estimateTiingoIngestion(input) {
  const response = await request('/tiingo/estimate', { method: 'POST', body: JSON.stringify(input) })
  return response.data.estimate
}

export async function syncTiingoDataset(input) {
  const response = await request('/tiingo/sync', { method: 'POST', body: JSON.stringify(input) })
  return response.data
}

export async function verifyTiingoCache(symbol = '') {
  const response = await request('/tiingo/cache/verify', { method: 'POST', body: JSON.stringify({ symbol: symbol || null }) })
  return response.data.verification
}

export async function getTiingoAcquisitionReport(limit = 500) {
  const response = await request(`/tiingo/acquisition-report?limit=${encodeURIComponent(limit)}`)
  return response.data.report
}

export async function listResearchUniverses(limit = 20) {
  const response = await request(`/research-universes?limit=${encodeURIComponent(limit)}`)
  return response.data
}

export async function getResearchUniverse(universeId) {
  const response = await request(`/research-universes/${encodeURIComponent(universeId)}`)
  return response.data.universe
}

export async function planUniverseAcquisition(universeId, input) {
  const response = await request(`/research-universes/${encodeURIComponent(universeId)}/acquisition-plan`, {
    method: 'POST',
    body: JSON.stringify(input)
  })
  return response.data.plan
}

export async function acquireResearchUniverse(planId) {
  const response = await request(`/universe-acquisitions/${encodeURIComponent(planId)}/run`, {
    method: 'POST',
    body: JSON.stringify({ confirmed: true, allowNetwork: true })
  })
  return response.data.acquisition
}

export async function getUniverseAcquisition(planId) {
  const response = await request(`/universe-acquisitions/${encodeURIComponent(planId)}`)
  return response.data.acquisition
}

export async function getUniverseSnapshot(snapshotId) {
  const response = await request(`/universe-snapshots/${encodeURIComponent(snapshotId)}`)
  return response.data.snapshot
}

export async function verifyUniverseSnapshot(snapshotId) {
  const response = await request(`/universe-snapshots/${encodeURIComponent(snapshotId)}/verify`, {
    method: 'POST'
  })
  return response.data.verification
}

export { normalizePortfolio }
