const SOURCE_LABELS = Object.freeze({
  demo: 'SYNTHETIC DEMO',
  csv: 'CSV IMPORT',
  'real-provider': 'PUBLIC EXTERNAL / REAL HISTORICAL',
  'public-external': 'PUBLIC EXTERNAL / REAL HISTORICAL',
  legacy: 'LEGACY / UNKNOWN'
})

function normalizeSourceKind(kind) {
  const normalized = String(kind || '').trim().toLowerCase()
  return Object.hasOwn(SOURCE_LABELS, normalized) ? normalized : 'legacy'
}

function marketDataSourceKind(marketData) {
  const declaredKind = marketData?.dataset?.providerKind
    || marketData?.provider?.kind
    || marketData?.providerKind
  if (declaredKind) return normalizeSourceKind(declaredKind)

  const sources = Array.isArray(marketData?.sources)
    ? marketData.sources
    : String(marketData?.sources || '').split(',')
  if (sources.some(source => String(source).trim().toUpperCase() === 'DEMO')) return 'demo'

  return 'legacy'
}

function sourceBadgeLabel(kind) {
  return SOURCE_LABELS[normalizeSourceKind(kind)]
}

export { marketDataSourceKind, normalizeSourceKind, sourceBadgeLabel }
