const QUERY_FIELDS = [
  ['strategy', 'strategyId'],
  ['version', 'version'],
  ['dataset', 'datasetId'],
  ['snapshot', 'snapshotId'],
  ['universe', 'universeId'],
  ['universeSnapshot', 'universeSnapshotId'],
  ['fromRun', 'fromRun'],
  ['experiment', 'experimentId'],
  ['step', 'workflowStep']
]

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function routeForPath(path) {
  if (path === 'strategies') return { page: 'strategies' }
  if (path === 'runs') return { page: 'runs' }
  if (path.startsWith('runs/')) {
    return { page: 'runs', runId: decodePathSegment(path.slice(5)) }
  }
  if (path === 'experiments') return { page: 'experiments' }
  if (path.startsWith('experiments/')) {
    return { page: 'experiments', experimentId: decodePathSegment(path.slice(12)) }
  }
  if (path === 'portfolio-strategies') return { page: 'portfolio-strategies' }
  if (path.startsWith('portfolio-strategies/')) {
    return {
      page: 'portfolio-strategies',
      portfolioRunId: decodePathSegment(path.slice(21))
    }
  }
  if (path === 'datasets') return { page: 'datasets' }
  if (path.startsWith('datasets/')) {
    return { page: 'datasets', datasetId: decodePathSegment(path.slice(9)) }
  }
  return { page: 'trade' }
}

export function parseAppRoute(hash = '') {
  const normalized = String(hash).replace(/^#\/?/, '')
  const queryStart = normalized.indexOf('?')
  const path = queryStart === -1 ? normalized : normalized.slice(0, queryStart)
  const query = queryStart === -1 ? '' : normalized.slice(queryStart + 1)
  const route = routeForPath(path.replace(/\/+$/, ''))
  const search = new URLSearchParams(query)

  for (const [queryKey, routeKey] of QUERY_FIELDS) {
    const value = search.get(queryKey)
    if (value && route[routeKey] === undefined) route[routeKey] = value
  }

  return route
}

function pathForRoute(route) {
  if (route.page === 'strategies') return 'strategies'
  if (route.page === 'runs' && route.runId) return `runs/${encodeURIComponent(route.runId)}`
  if (route.page === 'runs') return 'runs'
  if (route.page === 'experiments' && route.experimentId) {
    return `experiments/${encodeURIComponent(route.experimentId)}`
  }
  if (route.page === 'experiments') return 'experiments'
  if (route.page === 'portfolio-strategies' && route.portfolioRunId) {
    return `portfolio-strategies/${encodeURIComponent(route.portfolioRunId)}`
  }
  if (route.page === 'portfolio-strategies') return 'portfolio-strategies'
  if (route.page === 'datasets' && route.datasetId) {
    return `datasets/${encodeURIComponent(route.datasetId)}`
  }
  if (route.page === 'datasets') return 'datasets'
  return ''
}

export function buildAppHash(route = {}) {
  const path = pathForRoute(route)
  const search = new URLSearchParams()

  for (const [queryKey, routeKey] of QUERY_FIELDS) {
    const value = route[routeKey]
    const representedInPath = (routeKey === 'datasetId' && route.page === 'datasets')
      || (routeKey === 'experimentId' && route.page === 'experiments')
    if (value !== undefined && value !== null && value !== '' && !representedInPath) {
      search.set(queryKey, String(value))
    }
  }

  const query = search.toString()
  return `#/${path}${query ? `?${query}` : ''}`
}
