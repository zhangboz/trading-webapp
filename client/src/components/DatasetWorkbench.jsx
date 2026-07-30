import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  createDatasetSnapshot,
  getDataset,
  getDatasetQuality,
  getMarketDataProviderCapabilities,
  getTiingoStatus,
  getUniverseAcquisition,
  importDatasetPreview,
  acquireResearchUniverse,
  listDatasets,
  listDatasetSnapshots,
  listResearchUniverses,
  planUniverseAcquisition,
  persistDatasetRefresh,
  previewDataset,
  previewDatasetRefresh,
  estimateTiingoIngestion,
  syncTiingoDataset,
  verifyDatasetSnapshot
} from '../services/api'
import { normalizeSourceKind, sourceBadgeLabel } from '../utils/sourceProvenance'

function dateTime(value) {
  if (!value) return 'Not recorded'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function shortHash(value) {
  return value ? `${value.slice(0, 14)}…${value.slice(-8)}` : 'Unavailable'
}

function percent(value) {
  return value == null ? 'n/a' : `${(Number(value) * 100).toFixed(2)}%`
}

const provenanceManifestTemplate = {
  contract: 'MarketDataProvenanceManifest',
  version: 1,
  sourceName: 'Provider or archive name',
  homepageUrl: 'https://provider.example/',
  sourceUrl: 'https://provider.example/export-location',
  termsUrl: 'https://provider.example/terms',
  retrievedAt: '2026-07-19T00:00:00.000Z',
  symbol: 'AAPL',
  exchange: 'NASDAQ',
  timezone: 'America/New_York',
  timeframe: '1d',
  adjustmentPolicy: 'raw',
  checksum: { algorithm: 'sha256', value: 'replace-with-64-lowercase-hex-characters' },
  rowCount: 1,
  localResearchUsePermitted: true,
  localStoragePermitted: true,
  redistributionPolicy: 'restricted',
  importWarnings: [],
  licenseNotes: 'Record the permission or license basis; do not paste credentials.'
}

function SourceBadge({ kind }) {
  const normalizedKind = normalizeSourceKind(kind)
  return <span className={`dataset-source-badge dataset-source-${normalizedKind}`}>{sourceBadgeLabel(normalizedKind)}</span>
}

function DatasetIdentity({ dataset, compact = false, showHash = !compact }) {
  if (!dataset) return null
  return <div className={`dataset-identity ${dataset.provider.kind === 'demo' ? 'dataset-identity-demo' : ''}`}>
    <div className="dataset-identity-heading">
      <SourceBadge kind={dataset.provider.kind} />
      <strong>{dataset.name}</strong>
    </div>
    {dataset.provider.kind === 'demo' && <p className="dataset-demo-warning">Synthetic demonstration prices — never observed market data.</p>}
    <dl>
      <div><dt>Market</dt><dd>{dataset.symbol} · {dataset.timeframe}</dd></div>
      <div><dt>Available bars</dt><dd>{dataset.availableRange.barCount.toLocaleString()}</dd></div>
      <div><dt>Coverage</dt><dd>{dataset.coverage.expectedBars.toLocaleString()} expected · {dataset.coverage.missingBars.toLocaleString()} missing</dd></div>
      {!compact && <>
        <div><dt>Adjustment</dt><dd>{dataset.adjustmentStatus}</dd></div>
        <div><dt>Retrieved</dt><dd>{dateTime(dataset.retrievedAt)}</dd></div>
        {showHash && <div><dt>Snapshot hash</dt><dd><code title={dataset.currentSnapshot?.hash}>{shortHash(dataset.currentSnapshot?.hash)}</code></dd></div>}
      </>}
    </dl>
  </div>
}

function QualityReport({ quality }) {
  if (!quality) return <p className="workbench-help">Quality evidence has not been loaded.</p>
  const report = quality.report
  return <section className="dataset-quality-report" aria-labelledby="dataset-quality-title">
    <div className="section-heading-inline">
      <div><p className="card-title">Pinned quality pipeline v{report.version}</p><h3 id="dataset-quality-title">{report.valid ? 'Valid for persistence' : 'Rejected or quarantined'}</h3></div>
      <span className={`dataset-quality-state dataset-quality-${report.status}`}>{report.status}</span>
    </div>
    <div className="dataset-quality-metrics">
      <div><span>Expected</span><strong>{report.coverage.expectedBars.toLocaleString()}</strong></div>
      <div><span>Observed</span><strong>{report.coverage.observedBars.toLocaleString()}</strong></div>
      <div><span>Missing</span><strong>{report.coverage.missingBars.toLocaleString()}</strong></div>
      <div><span>Coverage</span><strong>{percent(report.coverage.coverageRatio)}</strong></div>
      <div><span>Closed periods</span><strong>{report.coverage.closedMarketDays || 0}</strong></div>
      <div><span>Unexpected</span><strong>{report.coverage.unexpectedBars || 0}</strong></div>
    </div>
    {[['Errors', report.errors], ['Warnings', report.warnings]].map(([label, items]) => <details key={label} open={label === 'Errors' && items.length > 0}>
      <summary>{label} ({items.length})</summary>
      {items.length ? <ol className="dataset-diagnostic-list">{items.map((item, index) => <li key={`${item.code}-${index}`}>
        <code>{item.code}</code><span>{item.message}</span><pre>{JSON.stringify(item.evidence || {}, null, 2)}</pre>
      </li>)}</ol> : <p>None.</p>}
    </details>)}
    <details><summary>Complete structured report</summary><pre>{JSON.stringify(report, null, 2)}</pre></details>
  </section>
}

function PreviewCard({ preview, onPersist, busy, persistLabel = 'Persist immutable dataset' }) {
  if (!preview) return null
  return <section className={`dataset-preview-card ${preview.canPersist ? 'valid' : 'invalid'}`} aria-live="polite">
    <div className="section-heading-inline">
      <div><p className="card-title">Validation preview · nothing persisted yet</p><h3>{preview.request.symbol} · {preview.request.timeframe}</h3></div>
      <SourceBadge kind={preview.provider.kind} />
    </div>
    {preview.provider.kind === 'demo' && <div className="dataset-demo-wall">SYNTHETIC DEMO DATA — NOT REAL PRICES</div>}
    {preview.metadata.provenanceManifest && <div className="dataset-manifest-proof">
      <strong>Provenance manifest verified</strong>
      <span>{preview.metadata.provenanceManifest.sourceName} · source retrieved {dateTime(preview.metadata.provenanceManifest.retrievedAt)}</span>
      <a href={preview.metadata.provenanceManifest.termsUrl} target="_blank" rel="noreferrer">Recorded terms / license</a>
      <code>{preview.metadata.provenanceManifestHash}</code>
    </div>}
    <div className="dataset-preview-grid">
      <div><span>Available</span><strong>{preview.availableRange.barCount.toLocaleString()} bars</strong></div>
      <div><span>Expected / missing</span><strong>{preview.quality.coverage.expectedBars.toLocaleString()} / {preview.quality.coverage.missingBars.toLocaleString()}</strong></div>
      <div><span>Adjustment</span><strong>{preview.adjustment.status}</strong></div>
      <div><span>Quality</span><strong>{preview.quality.status}</strong></div>
    </div>
    <QualityReport quality={{ report: preview.quality }} />
    <button type="button" className="primary" disabled={!preview.canPersist || Boolean(busy)} onClick={onPersist}>
      {busy ? 'Persisting…' : persistLabel}
    </button>
    {!preview.canPersist && <p className="dataset-rejection-note">Invalid data cannot be persisted. Correct the source file or request, then preview again.</p>}
  </section>
}

function IngestionForm({ capabilities, onPersisted }) {
  const providers = capabilities?.providers || []
  const [form, setForm] = useState({
    providerId: 'csv-import', name: '', symbol: 'TEST', timeframe: '1d',
    startDate: '2025-01-06', endDate: '2025-01-10', adjustmentStatus: 'raw',
    csvText: '', fileName: '', provenanceManifest: null, manifestFileName: ''
  })
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const provider = providers.find(item => item.id === form.providerId)

  const updateProvider = providerId => {
    const next = providers.find(item => item.id === providerId)
    setForm(previous => ({
      ...previous,
      providerId,
      timeframe: next?.timeframes?.[0] || '1d',
      adjustmentStatus: next?.adjustmentStatuses?.[0] || 'raw',
      symbol: next?.availableSymbols?.[0] || previous.symbol,
      csvText: '', fileName: '', provenanceManifest: null, manifestFileName: ''
    }))
    setPreview(null)
  }

  const readFile = async file => {
    if (!file) return
    try {
      const csvText = await file.text()
      setForm(previous => ({ ...previous, csvText, fileName: file.name }))
      setPreview(null)
    } catch (fileError) { setError(fileError.message) }
  }

  const readManifestFile = async file => {
    if (!file) return
    try {
      const provenanceManifest = JSON.parse(await file.text())
      setForm(previous => ({ ...previous, provenanceManifest, manifestFileName: file.name }))
      setPreview(null)
      setError(null)
    } catch (fileError) { setError(`Provenance manifest: ${fileError.message}`) }
  }

  const buildInput = () => ({
    symbol: form.symbol,
    timeframe: form.timeframe,
    startDate: form.startDate,
    endDate: form.endDate,
    adjustmentStatus: form.adjustmentStatus,
    timezone: 'America/New_York',
    session: 'us-equities-core',
    ...(form.providerId === 'csv-import' ? {
      csvText: form.csvText,
      ...(form.provenanceManifest ? { provenanceManifest: form.provenanceManifest } : {})
    } : {})
  })

  const validate = async () => {
    setBusy('preview')
    setError(null)
    try { setPreview(await previewDataset(form.providerId, buildInput())) }
    catch (requestError) { setError(requestError.message) }
    finally { setBusy('') }
  }

  const persist = async () => {
    setBusy('persist')
    setError(null)
    try {
      const dataset = await importDatasetPreview(preview.id, form.name || null)
      await onPersisted(dataset)
      setPreview(null)
    } catch (requestError) { setError(requestError.message) }
    finally { setBusy('') }
  }

  return <section className="dataset-ingestion card">
    <div className="section-heading-inline"><div><p className="card-title">Import or ingest</p><h2>Preview before persistence</h2><p>Every request runs through the same provider, calendar, and quality services used by the API and CLI.</p></div></div>
    {error && <div className="error-message">{error}</div>}
    <div className="dataset-form-grid">
      <label><span>Source adapter</span><select value={form.providerId} onChange={event => updateProvider(event.target.value)}>{providers.map(item => <option key={item.id} value={item.id} disabled={!item.configured}>{item.label}{item.kind === 'demo' ? ' — SYNTHETIC' : ''}{!item.configured ? ' — not configured' : ''}</option>)}</select></label>
      <label><span>Dataset name</span><input value={form.name} placeholder="Optional descriptive name" onChange={event => setForm(previous => ({ ...previous, name: event.target.value }))} /></label>
      <label><span>Symbol</span>{provider?.availableSymbols ? <select value={form.symbol} onChange={event => setForm(previous => ({ ...previous, symbol: event.target.value }))}>{provider.availableSymbols.map(symbol => <option key={symbol}>{symbol}</option>)}</select> : <input value={form.symbol} onChange={event => setForm(previous => ({ ...previous, symbol: event.target.value.toUpperCase() }))} />}</label>
      <label><span>Timeframe</span><select value={form.timeframe} onChange={event => { setForm(previous => ({ ...previous, timeframe: event.target.value })); setPreview(null) }}>{provider?.timeframes?.map(item => <option key={item}>{item}</option>)}</select></label>
      <label><span>Requested start</span><input type="date" value={form.startDate} onChange={event => { setForm(previous => ({ ...previous, startDate: event.target.value })); setPreview(null) }} /></label>
      <label><span>Requested end</span><input type="date" value={form.endDate} onChange={event => { setForm(previous => ({ ...previous, endDate: event.target.value })); setPreview(null) }} /></label>
      <label><span>Adjustment declaration</span><select value={form.adjustmentStatus} onChange={event => { setForm(previous => ({ ...previous, adjustmentStatus: event.target.value })); setPreview(null) }}>{provider?.adjustmentStatuses?.map(item => <option key={item}>{item}</option>)}</select></label>
      {form.providerId === 'csv-import' && <>
        <label className="dataset-file-field"><span>CSV file · max 5 MiB</span><input type="file" accept=".csv,text/csv" onChange={event => readFile(event.target.files?.[0])} /><small>{form.fileName || 'Daily: date; minute: ISO timestamp with Z or UTC offset.'}</small></label>
        <label className="dataset-file-field"><span>Provenance manifest · optional JSON</span><input type="file" accept=".json,application/json" onChange={event => readManifestFile(event.target.files?.[0])} /><small>{form.manifestFileName || 'Adds source, terms, rights, adjustment, checksum, and row-count evidence.'}</small></label>
      </>}
    </div>
    {form.providerId === 'csv-import' && <section className="dataset-import-guidance" aria-labelledby="licensed-import-title">
      <div><p className="card-title">Bring your own authorized export</p><h3 id="licensed-import-title">Import external CSV without losing provenance</h3></div>
      <ol><li>Obtain the CSV yourself under terms that permit local research and storage.</li><li>Create the versioned JSON manifest and calculate SHA-256 over the exact CSV bytes.</li><li>Upload both files; the server cross-checks identity, adjustment policy, checksum, and row count before preview.</li></ol>
      <p>CSV IMPORT is a transport label, not proof that the bars are licensed or genuine. Credentials must never be placed in either file.</p>
      <details><summary>Provenance manifest v1 template</summary><pre>{JSON.stringify(provenanceManifestTemplate, null, 2)}</pre></details>
    </section>}
    {provider?.kind === 'demo' && <div className="dataset-demo-wall">SYNTHETIC DEMO DATA — NOT REAL PRICES</div>}
    {provider && !provider.configured && <div className="inline-notice">{provider.label} requires {provider.environmentVariable}. Credentials are never returned, persisted, or logged.</div>}
    <button type="button" onClick={validate} disabled={Boolean(busy) || !provider?.configured || (form.providerId === 'csv-import' && !form.csvText)}>{busy === 'preview' ? 'Validating…' : 'Preview and validate'}</button>
    <PreviewCard preview={preview} onPersist={persist} busy={busy === 'persist'} />
  </section>
}

function RefreshForm({ dataset, onRefreshed }) {
  const [form, setForm] = useState({ startDate: dataset.requestedRange.startDate, endDate: dataset.requestedRange.endDate, adjustmentStatus: dataset.adjustmentStatus, csvText: '', fileName: '', provenanceManifest: null, manifestFileName: '' })
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)

  useEffect(() => {
    setForm({ startDate: dataset.requestedRange.startDate, endDate: dataset.requestedRange.endDate, adjustmentStatus: dataset.adjustmentStatus, csvText: '', fileName: '', provenanceManifest: null, manifestFileName: '' })
    setPreview(null)
  }, [dataset.id, dataset.requestedRange.startDate, dataset.requestedRange.endDate, dataset.adjustmentStatus])

  const validate = async () => {
    setBusy('preview')
    setError(null)
    try { setPreview(await previewDatasetRefresh(dataset.id, {
      startDate: form.startDate, endDate: form.endDate, adjustmentStatus: form.adjustmentStatus,
      ...(dataset.provider.kind === 'csv' ? {
        csvText: form.csvText,
        ...(form.provenanceManifest ? { provenanceManifest: form.provenanceManifest } : {})
      } : {})
    })) } catch (requestError) { setError(requestError.message) } finally { setBusy('') }
  }
  const persist = async () => {
    setBusy('persist')
    setError(null)
    try { await onRefreshed(await persistDatasetRefresh(dataset.id, preview.id, dataset.name)); setPreview(null) }
    catch (requestError) { setError(requestError.message) } finally { setBusy('') }
  }

  return <details className="dataset-refresh-panel">
    <summary>Preview a provider/source refresh</summary>
    <p>A successful refresh creates a new immutable revision and snapshot; prior bars and hashes remain stored.</p>
    {error && <div className="error-message">{error}</div>}
    <div className="dataset-form-grid">
      <label><span>Requested start</span><input type="date" value={form.startDate} onChange={event => setForm(previous => ({ ...previous, startDate: event.target.value }))} /></label>
      <label><span>Requested end</span><input type="date" value={form.endDate} onChange={event => setForm(previous => ({ ...previous, endDate: event.target.value }))} /></label>
      <label><span>Adjustment</span><input value={form.adjustmentStatus} readOnly /></label>
      {dataset.provider.kind === 'csv' && <>
        <label className="dataset-file-field"><span>Replacement CSV source</span><input type="file" accept=".csv,text/csv" onChange={async event => { const file = event.target.files?.[0]; if (file) { const csvText = await file.text(); setForm(previous => ({ ...previous, csvText, fileName: file.name })) } }} /><small>{form.fileName || 'Required for CSV refresh.'}</small></label>
        <label className="dataset-file-field"><span>Replacement provenance manifest</span><input type="file" accept=".json,application/json" onChange={async event => { const file = event.target.files?.[0]; if (!file) return; try { const provenanceManifest = JSON.parse(await file.text()); setForm(previous => ({ ...previous, provenanceManifest, manifestFileName: file.name })); setError(null) } catch (fileError) { setError(`Provenance manifest: ${fileError.message}`) } }} /><small>{form.manifestFileName || 'Recommended when the replacement is a provider export.'}</small></label>
      </>}
    </div>
    <button type="button" disabled={Boolean(busy) || (dataset.provider.kind === 'csv' && !form.csvText)} onClick={validate}>{busy === 'preview' ? 'Validating…' : 'Preview refresh'}</button>
    <PreviewCard preview={preview} onPersist={persist} busy={busy === 'persist'} persistLabel="Persist new immutable revision" />
  </details>
}

function DatasetDetail({ datasetId, navigate, onChanged }) {
  const [dataset, setDataset] = useState(null)
  const [quality, setQuality] = useState(null)
  const [snapshots, setSnapshots] = useState([])
  const [verification, setVerification] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)

  const load = useCallback(async () => {
    try {
      const [nextDataset, nextQuality, nextSnapshots] = await Promise.all([
        getDataset(datasetId, { revisions: true }), getDatasetQuality(datasetId), listDatasetSnapshots(datasetId)
      ])
      setDataset(nextDataset); setQuality(nextQuality); setSnapshots(nextSnapshots); setError(null)
    } catch (requestError) { setError(requestError.message) }
  }, [datasetId])
  useEffect(() => { load() }, [load])

  const createSnapshot = async () => {
    setBusy('snapshot')
    try { await createDatasetSnapshot(datasetId); await load(); await onChanged() }
    catch (requestError) { setError(requestError.message) } finally { setBusy('') }
  }
  const verify = async snapshotId => {
    setBusy(snapshotId)
    try { setVerification(await verifyDatasetSnapshot(datasetId, snapshotId)); setError(null) }
    catch (requestError) { setError(requestError.message) } finally { setBusy('') }
  }
  const refreshed = async next => { await load(); await onChanged(); setDataset(next) }

  if (error && !dataset) return <div className="error-message">{error}</div>
  if (!dataset) return <div className="card workbench-loading">Loading dataset evidence…</div>
  const provenanceManifest = dataset.providerMetadata?.provenanceManifest
  return <div className="dataset-detail-stack">
    <button type="button" className="back-link" onClick={() => navigate({ page: 'datasets' })}>← All datasets</button>
    {error && <div className="error-message">{error}</div>}
    <section className={`dataset-detail-hero card ${dataset.provider.kind === 'demo' ? 'dataset-detail-demo' : ''}`}>
      <div><SourceBadge kind={dataset.provider.kind} /><h2>{dataset.name}</h2><p>{dataset.provider.label} · adapter v{dataset.provider.adapterVersion}</p></div>
      <div className="dataset-hero-market"><strong>{dataset.symbol}</strong><span>{dataset.timeframe}</span></div>
      {dataset.provider.kind === 'demo' && <div className="dataset-demo-wall">SYNTHETIC DEMO DATA — DO NOT INTERPRET AS REAL MARKET HISTORY</div>}
      <DatasetIdentity dataset={dataset} showHash={false} />
      <details className="dataset-technical-identity">
        <summary>Technical dataset identity</summary>
        <div className="dataset-hash-block"><span>Provider-specific dataset identity</span><code>{dataset.datasetIdentity}</code><span>Immutable current snapshot</span><code>{dataset.currentSnapshot.id}</code><code>{dataset.currentSnapshot.hash}</code></div>
      </details>
    </section>

    <QualityReport quality={quality} />

    <section className="dataset-snapshots card">
      <div className="section-heading-inline"><div><p className="card-title">Immutable history</p><h2>Revisions and snapshots</h2></div><button type="button" onClick={createSnapshot} disabled={Boolean(busy)}>{busy === 'snapshot' ? 'Creating…' : 'Create snapshot from current revision'}</button></div>
      <div className="dataset-snapshot-list">{snapshots.map(item => <article key={item.id}>
        <div><strong>Revision {item.revision}</strong><span>{dateTime(item.retrievedAt)}</span></div>
        <code>{item.snapshot.id}</code><code>{item.snapshot.hash}</code>
        {item.providerMetadata?.cache && <span>Cache {item.providerMetadata.cache.status} · {item.providerMetadata.cache.upstreamRequestCount} upstream call(s) · changes {JSON.stringify(item.providerMetadata.cache.changeEvidence)}</span>}
        <span>{item.availableRange.barCount.toLocaleString()} bars · quality {item.quality.status}</span>
        <button type="button" disabled={Boolean(busy)} onClick={() => verify(item.snapshot.id)}>{busy === item.snapshot.id ? 'Verifying…' : 'Verify against current revision'}</button>
      </article>)}</div>
      {verification && <div className={`dataset-verification ${verification.matches ? 'matches' : 'changed'}`}>
        <strong>{verification.matches ? 'Snapshot matches the current revision exactly.' : 'Source/revision mutation detected; the stored snapshot is unchanged.'}</strong>
        <pre>{JSON.stringify({ matches: verification.matches, counts: verification.counts, comparedWithSameRevision: verification.comparedWithSameRevision }, null, 2)}</pre>
      </div>}
    </section>

    <section className="card dataset-provenance"><h2>Provenance and retrieval record</h2><dl><div><dt>Requested range</dt><dd>{dataset.requestedRange.startDate} → {dataset.requestedRange.endDate}</dd></div><div><dt>Available range</dt><dd>{dataset.availableRange.firstTimestamp} → {dataset.availableRange.lastTimestamp}</dd></div><div><dt>Timezone/session</dt><dd>{dataset.timezone} · {dataset.session}</dd></div><div><dt>Adjustment</dt><dd>{dataset.adjustmentStatus}</dd></div><div><dt>Raw payload hash</dt><dd><code>{dataset.rawPayloadHash}</code></dd></div></dl>{provenanceManifest && <div className="dataset-manifest-proof"><strong>{provenanceManifest.sourceName}</strong><a href={provenanceManifest.termsUrl} target="_blank" rel="noreferrer">Recorded terms / license</a><span>Source retrieval: {dateTime(provenanceManifest.retrievedAt)} · {provenanceManifest.exchange || 'exchange not declared'}</span><span>Redistribution: {provenanceManifest.redistributionPolicy}</span><code>{dataset.providerMetadata.provenanceManifestHash}</code></div>}<details><summary>Provider metadata</summary><pre>{JSON.stringify(dataset.providerMetadata, null, 2)}</pre></details></section>
    {dataset.provider.id === 'tiingo-eod' && <section className="card dataset-tiingo-proof"><p className="card-title">Local acquisition evidence</p><h2>Tiingo cache → immutable revision</h2><div className="dataset-manifest-proof"><strong>{dataset.providerMetadata?.cache?.status || 'cache status unavailable'}</strong><span>{dataset.providerMetadata?.cache?.upstreamRequestCount || 0} upstream request(s) for this revision · {bytes(dataset.providerMetadata?.cache?.responseBytes)}</span><span>Adjustment: {dataset.adjustmentStatus} · retrieved {dateTime(dataset.retrievedAt)}</span><span>Coverage: {dataset.requestedRange.startDate} → {dataset.requestedRange.endDate}</span><code>{dataset.currentSnapshot.hash}</code></div><p>Research consumers read this immutable snapshot. They do not contact Tiingo.</p></section>}
    <RefreshForm dataset={dataset} onRefreshed={refreshed} />
  </div>
}

function bytes(value) {
  const amount = Number(value || 0)
  if (amount < 1024) return `${amount} B`
  if (amount < 1024 * 1024) return `${(amount / 1024).toFixed(1)} KiB`
  return `${(amount / (1024 * 1024)).toFixed(1)} MiB`
}

function TiingoCachePanel({ onSynced }) {
  const [status, setStatus] = useState(null)
  const [form, setForm] = useState({ symbol: 'SPY', startDate: '2010-01-01', endDate: '', adjustmentStatus: 'provider-adjusted', cacheMode: 'cache-first' })
  const [estimate, setEstimate] = useState(null)
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const load = useCallback(async () => {
    try {
      const next = await getTiingoStatus()
      setStatus(next)
      setForm(previous => ({ ...previous, endDate: previous.endDate || next.lastCompletedSession }))
      setError(null)
      return next
    } catch (requestError) { setError(requestError.message); return null }
  }, [])
  useEffect(() => { load() }, [load])
  useEffect(() => {
    if (!form.symbol || !form.startDate || !form.endDate) return
    let current = true
    estimateTiingoIngestion(form)
      .then(next => { if (current) { setEstimate(next); setError(null) } })
      .catch(requestError => { if (current) { setEstimate(null); setError(requestError.message) } })
    return () => { current = false }
  }, [form])
  const sync = async () => {
    setBusy('sync'); setError(null); setResult(null)
    try {
      const next = await syncTiingoDataset(form)
      setResult(next)
      await load()
      await onSynced?.(next.dataset)
    } catch (requestError) { setError(requestError.message) } finally { setBusy('') }
  }
  const budget = status?.budget
  const usage = budget?.usage
  const canSync = estimate?.allowedByLocalBudget && (estimate.estimatedUpstreamRequests === 0 || status?.credentialConfigured)
  return <section className="tiingo-cache-panel card" aria-labelledby="tiingo-cache-title">
    <div className="section-heading-inline"><div><p className="card-title">Tiingo free-tier cache v6</p><h2 id="tiingo-cache-title">Download once. Research from immutable local snapshots.</h2></div><span className={`tiingo-config-state ${status?.credentialConfigured ? 'ready' : 'offline'}`}>{status?.credentialConfigured ? 'Starter configured · key hidden' : 'No network credential'}</span></div>
    <p>Automatic scheduling is <strong>{status?.schedulerEnabled ? 'ENABLED' : 'OFF'}</strong>. Ticker search is local-only. Raw and provider-adjusted datasets reuse the same cached Tiingo response.</p>
    {budget && <p className="tiingo-budget-note">{budget.note}</p>}
    {error && <div className="error-message">{error}</div>}
    {budget?.warnings?.map(warning => <div className="inline-notice" key={warning}>{warning}</div>)}
    {usage && <div className="tiingo-usage-grid">
      <div><span>Rolling hour</span><strong>{usage.rollingHourRequests.used} / {usage.rollingHourRequests.limit} calls</strong></div>
      <div><span>UTC day</span><strong>{usage.dailyRequests.used} / {usage.dailyRequests.limit} calls</strong></div>
      <div><span>UTC month</span><strong>{usage.monthlyUniqueSymbols.used} / {usage.monthlyUniqueSymbols.limit} symbols</strong></div>
      <div><span>Monthly response data</span><strong>{bytes(usage.monthlyResponseBytes.used)} / 750 MiB</strong></div>
    </div>}
    <div className="tiingo-sync-form">
      <label><span>Symbol</span><input value={form.symbol} maxLength="12" onChange={event => setForm(previous => ({ ...previous, symbol: event.target.value.toUpperCase() }))} /></label>
      <label><span>From</span><input type="date" value={form.startDate} onChange={event => setForm(previous => ({ ...previous, startDate: event.target.value }))} /></label>
      <label><span>Through completed session</span><input type="date" value={form.endDate} onChange={event => setForm(previous => ({ ...previous, endDate: event.target.value }))} /></label>
      <label><span>Dataset view</span><select value={form.adjustmentStatus} onChange={event => setForm(previous => ({ ...previous, adjustmentStatus: event.target.value }))}><option value="provider-adjusted">Provider-adjusted</option><option value="raw">Raw Tiingo fields</option></select></label>
      <label><span>Explicit cache mode</span><select value={form.cacheMode} onChange={event => setForm(previous => ({ ...previous, cacheMode: event.target.value }))}><option value="cache-only">cache-only · never network</option><option value="cache-first">cache-first · uncovered only</option><option value="refresh-tail">refresh-tail · newest sessions</option><option value="force-revalidate">force-revalidate · requested range</option></select></label>
    </div>
    {estimate && <div className={`tiingo-estimate ${estimate.allowedByLocalBudget ? 'allowed' : 'blocked'}`}>
      <strong>Estimate: {estimate.estimatedUpstreamRequests} upstream call{estimate.estimatedUpstreamRequests === 1 ? '' : 's'} · {estimate.estimatedNewSymbols} new monthly symbol{estimate.estimatedNewSymbols === 1 ? '' : 's'}</strong>
      <span>{estimate.fullyCovered ? 'Requested range is fully covered in the durable cache.' : `${estimate.cachedBarCount.toLocaleString()} cached bars; only listed uncovered intervals will use the network.`}</span>
      {estimate.networkIntervals.map(interval => <code key={`${interval.startDate}-${interval.endDate}`}>{interval.startDate} → {interval.endDate}</code>)}
      {estimate.blockingReasons.map(reason => <span key={reason}>Blocked: {reason}</span>)}
    </div>}
    <button type="button" onClick={sync} disabled={busy === 'sync' || !canSync}>{busy === 'sync' ? 'Syncing through guarded cache…' : 'Refresh from Tiingo'}</button>
    {result?.dataset && <div className="tiingo-sync-result"><strong>{result.dataset.name}</strong><span>Revision {result.dataset.revisionCount} · snapshot {shortHash(result.dataset.currentSnapshot.hash)}</span><span>{result.preview.metadata.cache.status} · {result.preview.metadata.cache.upstreamRequestCount} network call(s) · {bytes(result.preview.metadata.cache.responseBytes)}</span>{result.revisionEvidence?.contentChanged && <span>Provider content changed; a new immutable revision was created.</span>}</div>}
    <div className="tiingo-cache-symbols">
      {status?.cachedSymbols?.map(item => <article key={item.symbol}><strong>{item.symbol}</strong><span>{item.barCount.toLocaleString()} complete daily bars</span><span>{item.firstSession || 'empty'} → {item.lastSession || 'empty'}</span><span>Last retrieval: {dateTime(item.lastRetrieval)}</span><span>Last result: {item.lastCacheStatus || 'none'}</span></article>)}
      {status && !status.cachedSymbols.length && <div className="empty-card-state"><p>No Tiingo responses cached yet</p><span>Estimate first; the explicit refresh button is the only network action.</span></div>}
    </div>
  </section>
}

function UniverseCatalog({ catalog, onReload, onDatasetsChanged }) {
  const [plans, setPlans] = useState({})
  const [progress, setProgress] = useState({})
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const definitions = catalog?.definitions || []
  const snapshots = catalog?.snapshots || []

  const preview = async definition => {
    setBusy(`plan:${definition.id}`)
    setError(null)
    try {
      const plan = await planUniverseAcquisition(definition.id, {
        startDate: definition.requestedRange.startDate,
        endDate: definition.requestedRange.endDate,
        cacheMode: 'cache-first',
        includeSupport: true
      })
      setPlans(previous => ({ ...previous, [definition.id]: plan }))
      await onReload()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  const acquire = async definition => {
    const plan = plans[definition.id]
    if (!plan) return
    setBusy(`acquire:${definition.id}`)
    setError(null)
    let timer
    try {
      const operation = acquireResearchUniverse(plan.id)
      timer = setInterval(() => {
        getUniverseAcquisition(plan.id)
          .then(next => setProgress(previous => ({ ...previous, [definition.id]: next })))
          .catch(() => {})
      }, 700)
      const acquisition = await operation
      setProgress(previous => ({ ...previous, [definition.id]: acquisition }))
      await Promise.all([onReload(), onDatasetsChanged()])
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      clearInterval(timer)
      setBusy('')
    }
  }

  if (!definitions.length) return null
  return (
    <section className="universe-catalog card" aria-labelledby="universe-catalog-title">
      <div className="section-heading-inline">
        <div>
          <p className="card-title">Research universes</p>
          <h2 id="universe-catalog-title">Test ideas across markets, not just tickers</h2>
          <p>A named universe locks the membership, categories, data range, and exact snapshots used by panel experiments.</p>
        </div>
        <span className="count-badge">{definitions.length}</span>
      </div>
      {error && <div className="error-message">{error}</div>}
      <div className="universe-card-grid">
        {definitions.map(definition => {
          const latest = snapshots.find(item => (item.definitionId || item.definition?.id) === definition.id)
          const plan = plans[definition.id]
          const acquisition = progress[definition.id]
          const members = definition.members || []
          const support = definition.supportSeries || []
          const categories = [...new Set(members.map(item => item.category))]
          const resolvedCount = latest?.members?.length || 0
          return (
            <article key={definition.id} className="universe-card">
              <div className="universe-card-heading">
                <div><strong>{definition.name}</strong><span>{definition.id}</span></div>
                <span className={latest ? 'universe-ready' : 'universe-incomplete'}>{latest ? 'Ready for panel research' : 'Needs data'}</span>
              </div>
              <p>{definition.description}</p>
              <div className="universe-coverage">
                <span><strong>{resolvedCount}/{members.length}</strong> research members resolved</span>
                <span><strong>{categories.length}</strong> asset categories</span>
                <span><strong>{support.length}</strong> optional support series</span>
              </div>
              <div className="universe-category-chips">{categories.map(category => <span key={category}>{category.replaceAll('-', ' ')}</span>)}</div>
              {latest && <small>Immutable snapshot {shortHash(latest.hash)} · {latest.members.length} members</small>}
              {plan && (
                <div className={plan.summary?.canAcquire ? 'universe-plan allowed' : 'universe-plan blocked'}>
                  <strong>{plan.summary?.projectedUpstreamRequests || 0} projected provider calls · {bytes(plan.summary?.projectedResponseBytes)}</strong>
                  <span>{plan.summary?.fullyCoveredSeriesCount || 0} series already covered locally; {(plan.summary?.totalSeriesCount || 0) - (plan.summary?.fullyCoveredSeriesCount || 0)} need provider work.</span>
                  {(plan.summary?.blockingReasons || []).map(reason => <span key={reason}>Blocked: {reason}</span>)}
                </div>
              )}
              {acquisition && (
                <div className="universe-acquisition-progress" aria-live="polite">
                  <div><strong>{acquisition.state}</strong><span>{acquisition.progress.completed} of {acquisition.progress.total} complete{acquisition.progress.failed ? ` · ${acquisition.progress.failed} failed` : ''}</span></div>
                  <div className="experiment-progress-track"><span style={{ width: `${acquisition.progress.total ? (acquisition.progress.completed + acquisition.progress.failed) / acquisition.progress.total * 100 : 0}%` }} /></div>
                  {acquisition.members?.find(item => item.state === 'running') && <small>Now acquiring {acquisition.members.find(item => item.state === 'running').symbol}</small>}
                </div>
              )}
              <div className="universe-card-actions">
                <button type="button" disabled={Boolean(busy)} onClick={() => preview(definition)}>
                  {busy === `plan:${definition.id}` ? 'Checking coverage…' : 'Preview acquisition'}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={Boolean(busy) || !plan?.summary?.canAcquire}
                  onClick={() => acquire(definition)}
                >
                  {busy === `acquire:${definition.id}` ? 'Acquiring serially…' : 'Acquire reviewed plan'}
                </button>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}

function DatasetWorkbench({ datasetId, navigate }) {
  const [datasets, setDatasets] = useState([])
  const [universeCatalog, setUniverseCatalog] = useState(null)
  const [capabilities, setCapabilities] = useState(null)
  const [error, setError] = useState(null)
  const [showAddData, setShowAddData] = useState(false)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('all')
  const [page, setPage] = useState(1)
  const pageSize = 12
  const refresh = useCallback(async () => {
    try {
      const [items, manifest, universes] = await Promise.all([
        listDatasets(),
        getMarketDataProviderCapabilities(),
        listResearchUniverses()
      ])
      setDatasets(items); setCapabilities(manifest); setUniverseCatalog(universes); setError(null)
      return items
    } catch (requestError) { setError(requestError.message); return [] }
  }, [])
  useEffect(() => { refresh() }, [refresh])
  const counts = useMemo(() => datasets.reduce((result, item) => ({ ...result, [item.provider.kind]: (result[item.provider.kind] || 0) + 1 }), {}), [datasets])
  const memberCategory = useMemo(() => new Map(
    (universeCatalog?.definitions || []).flatMap(definition => (
      [...(definition.members || []), ...(definition.supportSeries || [])]
        .map(item => [item.symbol, item.category])
    ))
  ), [universeCatalog])
  const categories = useMemo(() => [...new Set(memberCategory.values())].sort(), [memberCategory])
  const filteredDatasets = useMemo(() => {
    const query = search.trim().toLowerCase()
    return datasets.filter(item => {
      const matchesQuery = !query || [item.symbol, item.name, item.provider?.label]
        .some(value => String(value || '').toLowerCase().includes(query))
      const matchesCategory = category === 'all' || memberCategory.get(item.symbol) === category
      return matchesQuery && matchesCategory
    })
  }, [category, datasets, memberCategory, search])
  const totalPages = Math.max(1, Math.ceil(filteredDatasets.length / pageSize))
  const visibleDatasets = filteredDatasets.slice((Math.min(page, totalPages) - 1) * pageSize, Math.min(page, totalPages) * pageSize)
  useEffect(() => { setPage(1) }, [search, category])
  if (datasetId) return <DatasetDetail datasetId={datasetId} navigate={navigate} onChanged={refresh} />

  return <div className="dataset-workbench-stack">
    <section className="dataset-trust-banner dataset-trust-banner-compact">
      <div><p className="card-title">Step 1 · Choose data</p><h2>Ready-to-use market data</h2><p>Pick an immutable dataset in Strategy Builder. Open a card here only when you need to inspect its history or evidence.</p></div>
      <div className="dataset-source-legend"><SourceBadge kind="demo" /><span>{counts.demo || 0}</span><SourceBadge kind="csv" /><span>{counts.csv || 0}</span><SourceBadge kind="real-provider" /><span>{counts['real-provider'] || 0}</span><SourceBadge kind="legacy" /><span>research records only</span></div>
      <button className="dataset-add-action" type="button" onClick={() => setShowAddData(true)}>Add or refresh data</button>
    </section>
    {error && <div className="error-message">{error}</div>}
    <UniverseCatalog catalog={universeCatalog} onReload={refresh} onDatasetsChanged={refresh} />
    <section className="dataset-catalog card">
      <div className="section-heading-inline"><div><p className="card-title">Available now</p><h2>Choose a dataset with confidence</h2><p>These snapshots are already local and ready for reproducible research.</p></div><span className="count-badge">{datasets.length}</span></div>
      <div className="dataset-catalog-controls">
        <label><span>Search datasets</span><input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Symbol or dataset name" /></label>
        <label><span>Asset category</span><select value={category} onChange={event => setCategory(event.target.value)}><option value="all">All categories</option>{categories.map(item => <option key={item} value={item}>{item.replaceAll('-', ' ')}</option>)}</select></label>
      </div>
      <div className="dataset-card-grid">{visibleDatasets.map(dataset => <button type="button" key={dataset.id} onClick={() => navigate({ page: 'datasets', datasetId: dataset.id })}><DatasetIdentity dataset={dataset} showHash={false} />{memberCategory.has(dataset.symbol) && <span className="dataset-category-tag">{memberCategory.get(dataset.symbol).replaceAll('-', ' ')}</span>}</button>)}</div>
      {filteredDatasets.length > pageSize && <div className="dataset-pagination"><button type="button" disabled={page <= 1} onClick={() => setPage(value => Math.max(1, value - 1))}>Previous</button><span>Page {Math.min(page, totalPages)} of {totalPages} · {filteredDatasets.length} matching datasets</span><button type="button" disabled={page >= totalPages} onClick={() => setPage(value => Math.min(totalPages, value + 1))}>Next</button></div>}
      {!datasets.length && <div className="empty-card-state"><p>No datasets yet</p><span>Add a source below; invalid previews are never persisted.</span></div>}
      {datasets.length > 0 && !filteredDatasets.length && <div className="empty-card-state"><p>No datasets match</p><span>Clear the search or choose another asset category.</span></div>}
    </section>
    <details
      className="dataset-advanced-panel"
      open={showAddData}
      onToggle={event => setShowAddData(event.currentTarget.open)}
    >
      <summary><span>Add or refresh data</span><small>Tiingo cache, CSV import, demo generation, and technical provider evidence</small></summary>
      <div className="dataset-advanced-content">
        <div className="dataset-demo-wall">Demo data is synthetic. CSV describes transport, not authenticity. Only positively proven external providers receive the real historical label.</div>
        <TiingoCachePanel onSynced={refresh} />
        <IngestionForm capabilities={capabilities} onPersisted={async dataset => { await refresh(); navigate({ page: 'datasets', datasetId: dataset.id }) }} />
        <section className="dataset-provider-manifest card"><p className="card-title">Technical evidence</p><h2>Available adapters</h2><div>{capabilities?.providers.map(provider => <article key={provider.id}><SourceBadge kind={provider.kind} /><strong>{provider.label}</strong><span>{provider.timeframes.join(', ')} · {provider.adjustmentStatuses.join(', ')}</span><span>{provider.configured ? 'Ready' : `Optional · configure ${provider.environmentVariable}`}</span></article>)}</div><details><summary>Versioned capability manifest</summary><pre>{JSON.stringify(capabilities, null, 2)}</pre></details></section>
      </div>
    </details>
  </div>
}

export { DatasetIdentity, SourceBadge }
export default DatasetWorkbench
