import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  cancelExperiment,
  createExperiment,
  getExperiment,
  getExperimentReport,
  getExperimentStatus,
  getStrategyVersion,
  listDatasets,
  listExperimentEvaluations,
  listExperiments,
  listStrategies,
  previewExperiment
} from '../services/api'
import { shortRunId } from '../utils/runIdentity'
import { DatasetIdentity, SourceBadge } from './DatasetWorkbench'
import { marketDataSourceKind, sourceBadgeLabel } from '../utils/sourceProvenance'

const terminalStates = new Set(['completed', 'failed', 'cancelled'])

function percent(value) {
  return value == null ? 'n/a' : `${(Number(value) * 100).toFixed(2)}%`
}

function number(value, digits = 2) {
  return value == null ? 'n/a' : Number(value).toFixed(digits)
}

function money(value) {
  return value == null ? 'n/a' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value)
}

function dateTime(value) {
  return value ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—'
}

function quickValues(definition) {
  if (definition.type === 'boolean') return [false, true]
  const value = Number(definition.default)
  const delta = definition.type === 'integer'
    ? Math.max(1, Math.round(Math.abs(value) * 0.25))
    : Math.max(0.01, Math.abs(value) * 0.25)
  const clamp = next => Math.min(definition.maximum ?? next, Math.max(definition.minimum ?? next, next))
  return [...new Set([clamp(value - delta), clamp(value), clamp(value + delta)].map(item => definition.type === 'integer' ? Math.round(item) : Number(item.toFixed(6))))]
}

function gridDefaults(schema) {
  return Object.fromEntries(Object.entries(schema?.properties || {}).map(([name, definition]) => [name, quickValues(definition).join(', ')]))
}

function parseGrid(schema, inputs) {
  return Object.fromEntries(Object.entries(schema?.properties || {}).map(([name, definition]) => {
    const raw = String(inputs[name] ?? '').split(',').map(item => item.trim()).filter(Boolean)
    if (!raw.length) throw new Error(`${name} needs at least one value`)
    const values = definition.type === 'boolean'
      ? raw.map(item => {
        if (!['true', 'false'].includes(item.toLowerCase())) throw new Error(`${name} accepts true or false`)
        return item.toLowerCase() === 'true'
      })
      : raw.map(item => {
        const parsed = Number(item)
        if (!Number.isFinite(parsed)) throw new Error(`${name} values must be numbers`)
        if (definition.type === 'integer' && !Number.isInteger(parsed)) throw new Error(`${name} values must be integers`)
        return parsed
      })
    return [name, { values }]
  }))
}

function MetricGrid({ metrics, label }) {
  if (!metrics) return null
  const items = [
    ['Historical return', percent(metrics.totalReturn)],
    ['Excess vs benchmark', percent(metrics.excessReturn)],
    ['Annualized return', percent(metrics.annualizedReturn)],
    ['Maximum drawdown', percent(metrics.maximumDrawdown)],
    ['Sharpe ratio', number(metrics.sharpeRatio)],
    ['Sortino ratio', number(metrics.sortinoRatio)],
    ['Completed round trips', String(metrics.completedRoundTrips ?? 0)],
    ['Modeled costs', `${money(metrics.totalFees)} + ${money(metrics.modeledSlippage)} slippage`]
  ]
  return (
    <section className="experiment-metric-section" aria-label={label}>
      <h3>{label}</h3>
      <div className="experiment-metrics">
        {items.map(([name, value]) => <div key={name}><span>{name}</span><strong>{value}</strong></div>)}
      </div>
    </section>
  )
}

function MiniLine({ points, field = 'equity', label }) {
  const path = useMemo(() => {
    const values = (points || []).map(point => Number(point[field])).filter(Number.isFinite)
    if (values.length < 2) return ''
    const minimum = Math.min(...values)
    const maximum = Math.max(...values)
    const range = maximum - minimum || 1
    return values.map((value, index) => {
      const x = index / (values.length - 1) * 100
      const y = 38 - (value - minimum) / range * 34
      return `${index ? 'L' : 'M'} ${x.toFixed(3)} ${y.toFixed(3)}`
    }).join(' ')
  }, [points, field])
  if (!path) return <div className="experiment-chart-empty">Not enough observations for {label.toLowerCase()}.</div>
  return <div className="experiment-chart"><span>{label}</span><svg viewBox="0 0 100 42" preserveAspectRatio="none" role="img" aria-label={label}><path d={path} /></svg></div>
}

function CandidateEvidence({ result, spec }) {
  const dimensions = spec.searchSpace.dimensions
  const board = result.leaderboard || []
  const heatmap = dimensions.length === 2 && dimensions.every(item => item.values.length > 1) && spec.type === 'parameter-sweep'
  const valueFor = item => item.objectiveValue ?? item.meanTrainingObjective
  const values = board.map(valueFor).filter(Number.isFinite)
  const minimum = Math.min(...values)
  const maximum = Math.max(...values)
  const color = value => {
    if (!Number.isFinite(value)) return 'hsl(220 12% 22%)'
    const ratio = maximum === minimum ? 0.5 : (value - minimum) / (maximum - minimum)
    return `hsl(${215 - ratio * 70} 48% ${22 + ratio * 20}%)`
  }
  return (
    <section className="experiment-evidence-card">
      <div className="section-heading-inline"><div><p className="card-title">Parameter evidence</p><h3>Complete candidate leaderboard</h3></div><span className="count-badge">{board.length}</span></div>
      {heatmap && (
        <div className="experiment-heatmap" style={{ '--heat-columns': dimensions[1].values.length }} aria-label="Two-dimensional parameter heatmap">
          {dimensions[0].values.flatMap(first => dimensions[1].values.map(second => {
            const item = board.find(candidate => candidate.parameters[dimensions[0].name] === first && candidate.parameters[dimensions[1].name] === second)
            const value = valueFor(item || {})
            return <div key={`${first}-${second}`} style={{ background: color(value) }} title={`${dimensions[0].name}=${first}, ${dimensions[1].name}=${second}`}><strong>{number(value, 3)}</strong><span>{first} / {second}</span></div>
          }))}
        </div>
      )}
      <div className="strategy-table-wrap">
        <table>
          <thead><tr><th>Rank</th><th>Parameters</th><th>{result.objective.metric}</th><th>Eligible</th><th>Trades</th><th>Drawdown</th></tr></thead>
          <tbody>{board.map(item => <tr key={item.evaluationId || item.candidateIndex}>
            <td>{item.rank}</td><td><code>{JSON.stringify(item.parameters)}</code></td><td>{number(valueFor(item), 4)}</td>
            <td>{item.eligible == null ? `${item.selectedFoldCount || 0} folds selected` : (item.eligible ? 'yes' : 'no')}</td>
            <td>{item.metrics?.completedRoundTrips ?? 'fold summary'}</td><td>{item.metrics ? percent(item.metrics.maximumDrawdown) : '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>
  )
}

function warningScopeLabel(scope = {}) {
  const labels = {
    'selected-result': 'Selected result',
    'individual-candidate': 'Individual candidate',
    'selected-cost-stress': 'Selected cost stress',
    'aggregate-out-of-sample': 'Aggregate out-of-sample',
    'aggregate-cost-stress': 'Aggregate cost stress',
    'fold-validation': 'Fold validation',
    'fold-selection': 'Fold selection',
    'fold-training-candidate': 'Fold training candidate',
    'fold-cost-stress': 'Fold cost stress',
    'locked-test': 'Locked test',
    'locked-test-cost-stress': 'Locked-test cost stress',
    'experiment-protocol': 'Experiment protocol'
  }
  const suffix = [scope.fold ? `fold ${scope.fold}` : '', scope.candidateIndex != null ? `candidate ${scope.candidateIndex}` : ''].filter(Boolean).join(' · ')
  return `${labels[scope.kind] || scope.kind || 'Unspecified scope'}${suffix ? ` · ${suffix}` : ''}`
}

function ChildEvaluationPager({ experimentId, total }) {
  const [pageData, setPageData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const load = async page => {
    setLoading(true)
    setError(null)
    try { setPageData(await listExperimentEvaluations(experimentId, { page, limit: 25 })) } catch (requestError) { setError(requestError.message) } finally { setLoading(false) }
  }
  return <details onToggle={event => { if (event.currentTarget.open && !pageData && !loading) load(1) }}>
    <summary>Child evaluations ({total})</summary>
    {loading && <p>Loading one bounded page…</p>}
    {error && <div className="error-message">{error}</div>}
    {pageData && <>
      <ul className="evaluation-links">{pageData.items.map(item => <li key={item.id}><a href={`/api/experiments/${encodeURIComponent(experimentId)}/evaluations/${encodeURIComponent(item.id)}`} target="_blank" rel="noreferrer">{item.id} · {item.role}{item.fold ? ` · fold ${item.fold}` : ''}</a></li>)}</ul>
      <div className="experiment-pagination"><button type="button" disabled={!pageData.hasPrevious || loading} onClick={() => load(pageData.page - 1)}>Previous</button><span>Page {pageData.page} of {Math.max(1, pageData.totalPages)}</span><button type="button" disabled={!pageData.hasNext || loading} onClick={() => load(pageData.page + 1)}>Next</button></div>
    </>}
  </details>
}

function ExperimentResult({ experiment, report, source }) {
  const result = experiment.result
  const spec = experiment.spec
  const providerKind = marketDataSourceKind(spec.marketData)
  const datasetEvidence = spec.marketData.dataset
  const tiingoCacheEvidence = datasetEvidence?.providerId === 'tiingo-eod' ? datasetEvidence.providerMetadata?.cache : null
  const headline = result.outOfSample?.metrics || result.selected?.metrics || null
  const equity = result.outOfSample?.histories?.equity || result.selected?.histories?.equity || []
  return (
    <div className="experiment-result-stack">
      <section className="experiment-result-hero">
        <div><p className="card-title">Dedicated experiment result</p><h2>{spec.type === 'walk-forward' ? 'Walk-forward out-of-sample evidence' : 'In-sample parameter sweep'}</h2>
          <p>{spec.type === 'walk-forward' ? 'Parameters were selected on each training window, then evaluated once on the immediately following unseen window.' : 'Every candidate used the same period. Treat this as sensitivity evidence, not out-of-sample validation.'}</p></div>
        <span className="experiment-hash">{spec.hash.slice(0, 14)}</span>
      </section>

      <section className={`experiment-dataset-proof ${providerKind === 'demo' ? 'dataset-identity-demo' : ''}`}>
        <SourceBadge kind={providerKind} />
        {providerKind === 'demo' && <strong>SYNTHETIC DEMO DATA — NOT REAL MARKET HISTORY</strong>}
        <span>{spec.marketData.symbol} · {spec.marketData.timeframe} · {spec.marketData.barCount.toLocaleString()} bars</span>
        <code>{spec.marketData.snapshotId}</code>
        <code>{spec.marketData.hash}</code>
        {datasetEvidence?.providerId === 'tiingo-eod' && <><span>Tiingo · {datasetEvidence.adjustmentStatus} · retrieved {datasetEvidence.retrievedAt}</span><span>{spec.marketData.firstTimestamp?.slice(0, 10)} → {spec.marketData.lastTimestamp?.slice(0, 10)}</span><span>Acquisition cache: {tiingoCacheEvidence?.status || 'recorded'} · {tiingoCacheEvidence?.upstreamRequestCount ?? 0} upstream call(s) for the immutable revision</span></>}
      </section>
      <p className="research-performance-disclaimer">Historical experiment profitability is not evidence of future profit.</p>

      <MetricGrid metrics={headline} label={spec.type === 'walk-forward' ? 'Aggregated out-of-sample metrics' : 'Selected in-sample candidate metrics'} />
      {result.lockedTest && <MetricGrid metrics={result.lockedTest.metrics} label="Final untouched locked-test metrics" />}

      <section className="experiment-warning-panel" aria-labelledby="robustness-warnings">
        <div className="section-heading-inline"><div><p className="card-title">Evidence checks</p><h3 id="robustness-warnings">Robustness warnings</h3></div><span className="count-badge">{result.warnings.length}</span></div>
        {result.warnings.length ? result.warnings.map(warning => <article key={`${warning.code}-${JSON.stringify(warning.scope)}-${JSON.stringify(warning.evidence)}`}><span className="warning-scope">{warningScopeLabel(warning.scope)}</span><strong>{warning.code.replaceAll('_', ' ')}</strong><p>{warning.message}</p><code>{JSON.stringify(warning.evidence || {})}</code></article>) : <p>No generated warning. That does not establish future performance.</p>}
      </section>

      <CandidateEvidence result={result} spec={spec} />

      {result.folds.length > 0 && <section className="experiment-evidence-card">
        <p className="card-title">Chronological validation</p><h3>Fold-by-fold selections and degradation</h3>
        <div className="strategy-table-wrap"><table><thead><tr><th>Fold</th><th>Training range</th><th>Validation range</th><th>Selected parameters</th><th>Train objective</th><th>Validation objective</th><th>Degradation</th></tr></thead>
          <tbody>{result.folds.map(fold => <tr key={fold.fold}><td>{fold.fold}</td><td>{fold.windows.training.firstTimestamp.slice(0, 10)} → {fold.windows.training.lastTimestamp.slice(0, 10)}</td><td>{fold.windows.validation.firstTimestamp.slice(0, 10)} → {fold.windows.validation.lastTimestamp.slice(0, 10)}</td><td><code>{JSON.stringify(fold.selectedParameters)}</code></td><td>{number(fold.training.objectiveValue, 4)}</td><td>{number(fold.validation.objectiveValue, 4)}</td><td>{percent(fold.degradation.relative)}</td></tr>)}</tbody>
        </table></div>
      </section>}

      <section className="experiment-cost-grid">
        <div><p className="card-title">Cost stress</p><h3>Baseline vs conservative</h3><p>Selection profile: <strong>{spec.executionProfiles.selection.id}</strong></p><p>Stress profile: <strong>{spec.executionProfiles.stress.id}</strong></p>{result.costComparison ? <><p>Baseline return: {percent(result.costComparison.selection.totalReturn)}</p><p>Conservative return: {percent(result.costComparison.conservative.totalReturn)}</p></> : <p>The selected and stress profiles are identical.</p>}</div>
        <div><p className="card-title">Parameter stability</p><h3>Across folds</h3>{result.parameterStability ? <><p>{result.parameterStability.uniqueSelections} distinct selections</p><p>Dominant selection share: {percent(result.parameterStability.dominantShare)}</p><code>{JSON.stringify(result.parameterStability.finalParameters)}</code></> : <p>Not applicable to a single-period sweep.</p>}</div>
      </section>

      <section className="experiment-evidence-card"><p className="card-title">Historical path</p><h3>Equity and drawdown evidence</h3><div className="experiment-chart-grid"><MiniLine points={equity} label="Equity path" /><MiniLine points={equity} field="drawdown" label="Drawdown path" /></div></section>

      <section className="experiment-detail-grid">
        <details open><summary>Exact research identity</summary><dl><dt>Strategy source hash</dt><dd><code>{spec.strategy.contentHash}</code></dd><dt>Canonical AST hash</dt><dd><code>{spec.strategy.astHash}</code></dd><dt>Dataset snapshot</dt><dd><code>{spec.marketData.snapshotId}</code></dd><dt>Dataset hash</dt><dd><code>{spec.marketData.hash}</code></dd><dt>Experiment spec hash</dt><dd><code>{spec.hash}</code></dd></dl></details>
        <details><summary>Strategy source</summary><pre>{source?.source || 'Source unavailable.'}</pre></details>
        <details><summary>Settings and immutable spec</summary><pre>{JSON.stringify(spec, null, 2)}</pre></details>
        <ChildEvaluationPager experimentId={experiment.id} total={result.evaluationCount} />
        <details><summary>Raw JSON</summary><pre>{JSON.stringify(result, null, 2)}</pre></details>
        <details><summary>Markdown report</summary><pre>{report?.markdown || 'Report unavailable.'}</pre></details>
      </section>
    </div>
  )
}

function ExperimentDetail({ experimentId, navigate }) {
  const [experiment, setExperiment] = useState(null)
  const [report, setReport] = useState(null)
  const [source, setSource] = useState(null)
  const [error, setError] = useState(null)

  const refresh = useCallback(async () => {
    try {
      const status = await getExperimentStatus(experimentId)
      setExperiment(status)
      setError(null)
      if (status.state === 'completed') {
        const [current, nextReport] = await Promise.all([
          getExperiment(experimentId),
          getExperimentReport(experimentId),
        ])
        const nextSource = await getStrategyVersion(current.spec.strategy.id, current.spec.strategy.version)
        setExperiment(current)
        setReport(nextReport)
        setSource(nextSource)
        return current
      }
      return status
    } catch (requestError) {
      setError(requestError.message)
      return null
    }
  }, [experimentId])

  useEffect(() => {
    let active = true
    let timer
    const poll = async () => {
      const current = await refresh()
      if (active && current && !terminalStates.has(current.state)) timer = setTimeout(poll, 600)
    }
    poll()
    return () => { active = false; clearTimeout(timer) }
  }, [refresh])

  const cancel = async () => {
    try { setExperiment(await cancelExperiment(experimentId)) } catch (requestError) { setError(requestError.message) }
  }

  if (error) return <div className="error-message">{error}</div>
  if (!experiment) return <div className="card workbench-loading">Loading experiment…</div>
  return <div className="experiment-detail-page">
    <button type="button" className="back-link" onClick={() => navigate({ page: 'experiments' })}>← Experiment Lab</button>
    {!terminalStates.has(experiment.state) && <section className="experiment-progress-card card">
      <div className="section-heading-inline"><div><p className="card-title">Durable worker</p><h2>{experiment.state === 'cancelling' ? 'Cancelling between evaluations…' : 'Experiment in progress'}</h2></div><span className={`run-state run-state-${experiment.state}`}>{experiment.state}</span></div>
      <div className="experiment-progress-track"><span style={{ width: `${experiment.progress.percentage}%` }} /></div>
      <p>{experiment.progress.completedEvaluations} of {experiment.progress.totalEvaluations} evaluations · {number(experiment.progress.percentage, 1)}%</p>
      {experiment.progress.current && <code>{JSON.stringify(experiment.progress.current)}</code>}
      <button type="button" className="danger-button" onClick={cancel} disabled={experiment.state === 'cancelling'}>Cancel experiment</button>
    </section>}
    {experiment.state === 'failed' && <div className="error-message"><strong>{experiment.failure?.code}</strong>: {experiment.failure?.message}</div>}
    {experiment.state === 'cancelled' && <section className="card empty-card-state"><h2>Experiment cancelled</h2><p>Completed child evaluations remain associated with this experiment for audit.</p></section>}
    {experiment.state === 'completed' && (experiment.result
      ? <ExperimentResult experiment={experiment} report={report} source={source} />
      : <div className="card workbench-loading">Loading completed experiment evidence…</div>)}
  </div>
}

function ExperimentBuilder({ onCreated }) {
  const [mode, setMode] = useState('quick')
  const [strategies, setStrategies] = useState([])
  const [datasets, setDatasets] = useState([])
  const [datasetId, setDatasetId] = useState('')
  const [strategyId, setStrategyId] = useState('')
  const [strategy, setStrategy] = useState(null)
  const [grid, setGrid] = useState({})
  const [form, setForm] = useState({
    startingCash: '10000',
    type: 'walk-forward', objective: 'total-return', selectionProfile: 'baseline', stressProfile: 'conservative',
    walkMode: 'rolling', trainingBars: '126', validationBars: '42', stepBars: '42', lockedTestBars: '42'
  })
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)

  useEffect(() => {
    listStrategies().then(items => {
      setStrategies(items)
      setStrategyId(items.find(item => item.id === 'sma-crossover')?.id || items[0]?.id || '')
    }).catch(requestError => setError(requestError.message))
  }, [])

  useEffect(() => {
    listDatasets().then(items => {
      setDatasets(items)
      const preferred = items.find(item => item.provider.kind !== 'demo') || items[0]
      setDatasetId(preferred?.id || '')
    }).catch(requestError => setError(requestError.message))
  }, [])

  useEffect(() => {
    const selected = strategies.find(item => item.id === strategyId)
    if (!selected) return
    let active = true
    setStrategy(null)
    setGrid({})
    setPreview(null)
    getStrategyVersion(selected.id, selected.latestVersion).then(item => {
      if (!active) return
      setStrategy(item)
      setGrid(gridDefaults(item.parameterSchema))
    }).catch(requestError => {
      if (active) setError(requestError.message)
    })
    return () => { active = false }
  }, [strategies, strategyId])

  const selectedDataset = datasets.find(item => item.id === datasetId) || null
  const updateForm = (field, value) => {
    setForm(previous => ({ ...previous, [field]: value }))
    setPreview(null)
    setError(null)
  }

  const buildInput = () => {
    if (!strategy) throw new Error('Choose a saved strategy version')
    if (!selectedDataset?.currentSnapshot?.id) throw new Error('Choose a persisted immutable dataset snapshot')
    const type = mode === 'quick' ? 'parameter-sweep' : form.type
    return {
      type,
      strategyId: strategy.id,
      strategyVersion: strategy.version,
      marketDataSnapshotId: selectedDataset.currentSnapshot.id,
      startingCash: Number(form.startingCash),
      searchSpace: parseGrid(strategy.parameterSchema, grid),
      objective: form.objective,
      executionProfiles: { selection: form.selectionProfile, stress: form.stressProfile },
      ...(type === 'walk-forward' ? { validation: {
        mode: form.walkMode,
        trainingBars: Number(form.trainingBars), validationBars: Number(form.validationBars),
        stepBars: Number(form.stepBars), lockedTestBars: Number(form.lockedTestBars)
      } } : {})
    }
  }

  const previewWorkload = async () => {
    setBusy('preview')
    setError(null)
    setPreview(null)
    try { setPreview(await previewExperiment(buildInput())) } catch (requestError) { setError(requestError.message) } finally { setBusy('') }
  }

  const launch = async () => {
    if (!preview) return
    setBusy('launch')
    setError(null)
    try {
      onCreated(await createExperiment({ ...buildInput(), expectedSpecHash: preview.spec.hash }))
    } catch (requestError) {
      setPreview(null)
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  return <section className="experiment-builder card">
    <div className="experiment-builder-heading"><div><p className="card-title">New controlled study</p><h2>Design an experiment before reading the outcome</h2><p>Make the grid, validation windows, objective, and costs explicit. Launch is bound to the exact previewed contract.</p></div><div className="experiment-mode-switch" role="group" aria-label="Experiment setup mode"><button type="button" className={mode === 'quick' ? 'active' : ''} onClick={() => { setMode('quick'); setPreview(null); setError(null) }}>Quick robustness check</button><button type="button" className={mode === 'advanced' ? 'active' : ''} onClick={() => { setMode('advanced'); setPreview(null); setError(null) }}>Advanced experiment</button></div></div>
    {error && <div className="error-message">{error}</div>}
    <div className="experiment-form-grid">
      <label className="experiment-dataset-select"><span>Immutable dataset snapshot</span><select value={datasetId} onChange={event => { setDatasetId(event.target.value); setPreview(null); setError(null) }}><option value="">Choose a dataset</option>{datasets.map(item => <option key={item.id} value={item.id}>[{sourceBadgeLabel(item.provider.kind)}] {item.name} · {item.symbol} {item.timeframe}</option>)}</select></label>
      <label><span>Saved strategy</span><select value={strategyId} onChange={event => { setStrategyId(event.target.value); setStrategy(null); setGrid({}); setPreview(null); setError(null) }}>{strategies.map(item => <option key={item.id} value={item.id}>{item.name} · v{item.latestVersion}</option>)}</select></label>
      <label><span>Starting cash</span><input type="number" min="100" value={form.startingCash} onChange={event => updateForm('startingCash', event.target.value)} /></label>
      <label><span>Selection objective</span><select value={form.objective} onChange={event => updateForm('objective', event.target.value)}><option value="total-return">Total return</option><option value="excess-return">Excess return</option><option value="sharpe-ratio">Sharpe ratio</option><option value="calmar-ratio">Calmar ratio</option></select></label>
      <label><span>Selection costs</span><select value={form.selectionProfile} onChange={event => updateForm('selectionProfile', event.target.value)}><option value="baseline">Baseline costs</option><option value="conservative">Conservative costs</option></select></label>
      <label><span>Stress costs</span><select value={form.stressProfile} onChange={event => updateForm('stressProfile', event.target.value)}><option value="conservative">Conservative costs</option><option value="baseline">Baseline costs</option></select></label>
    </div>
    {selectedDataset ? <DatasetIdentity dataset={selectedDataset} compact /> : <div className="inline-notice">Create or import a dataset before launching an experiment.</div>}
    {mode === 'advanced' && <div className="experiment-advanced-grid"><label><span>Protocol</span><select value={form.type} onChange={event => updateForm('type', event.target.value)}><option value="walk-forward">Walk-forward validation</option><option value="parameter-sweep">Single-period parameter sweep</option></select></label>{form.type === 'walk-forward' && <><label><span>Window style</span><select value={form.walkMode} onChange={event => updateForm('walkMode', event.target.value)}><option value="rolling">Rolling training</option><option value="expanding">Expanding training</option></select></label><label><span>Training bars</span><input type="number" value={form.trainingBars} onChange={event => updateForm('trainingBars', event.target.value)} /></label><label><span>Validation bars</span><input type="number" value={form.validationBars} onChange={event => updateForm('validationBars', event.target.value)} /></label><label><span>Step bars</span><input type="number" value={form.stepBars} onChange={event => updateForm('stepBars', event.target.value)} /></label><label><span>Locked test bars</span><input type="number" value={form.lockedTestBars} onChange={event => updateForm('lockedTestBars', event.target.value)} /></label></>}</div>}
    <fieldset className="experiment-grid-editor"><legend>Visible, editable parameter grid</legend>{Object.entries(strategy?.parameterSchema?.properties || {}).map(([name, definition]) => <label key={name}><span>{name}</span><input value={grid[name] || ''} onChange={event => { setGrid(previous => ({ ...previous, [name]: event.target.value })); setPreview(null); setError(null) }} /><small>Comma-separated {definition.type} values · default {String(definition.default)}</small></label>)}</fieldset>
    <div className="experiment-actions"><button type="button" onClick={previewWorkload} disabled={Boolean(busy) || !strategy}>{busy === 'preview' ? 'Previewing…' : (strategy ? 'Preview workload' : 'Loading strategy…')}</button><button type="button" className="primary" onClick={launch} disabled={!preview || Boolean(busy)}>{busy === 'launch' ? 'Launching…' : 'Launch exact preview'}</button></div>
    {preview && <section className="experiment-preview" aria-live="polite"><div><span>Candidates</span><strong>{preview.workload.candidateCount}</strong></div><div><span>Folds</span><strong>{preview.workload.foldCount}</strong></div><div><span>Total evaluations</span><strong>{preview.workload.totalEvaluations}</strong></div><div><span>Preview contract</span><code>{preview.spec.hash.slice(0, 14)}</code></div>{preview.workload.lockedTest ? <p>Locked test: {preview.workload.lockedTest.barCount} bars, {preview.workload.lockedTest.firstTimestamp.slice(0, 10)} to {preview.workload.lockedTest.lastTimestamp.slice(0, 10)}.</p> : <p>No untouched final test period. The report will warn about this.</p>}</section>}
  </section>
}

function ExperimentLab({ experimentId, navigate }) {
  const [experiments, setExperiments] = useState([])
  const [error, setError] = useState(null)
  const refresh = useCallback(() => listExperiments(30).then(setExperiments).catch(requestError => setError(requestError.message)), [])
  useEffect(() => { if (!experimentId) refresh() }, [experimentId, refresh])
  if (experimentId) return <ExperimentDetail experimentId={experimentId} navigate={navigate} />
  return <div className="experiment-lab-stack">
    {error && <div className="error-message">{error}</div>}
    <ExperimentBuilder onCreated={experiment => navigate({ page: 'experiments', experimentId: experiment.id })} />
    <section className="experiment-history card"><div className="section-heading-inline"><div><p className="card-title">Research log</p><h2>Recent experiments</h2></div><span className="count-badge">{experiments.length}</span></div>
      <div className="experiment-history-list">{experiments.map(item => <button type="button" key={item.id} onClick={() => navigate({ page: 'experiments', experimentId: item.id })}><span className={`run-state run-state-${item.state}`}>{item.state}</span><strong><SourceBadge kind={marketDataSourceKind(item.spec.marketData)} />{item.spec.strategy.id} · {item.spec.type}</strong><span>{item.spec.marketData.symbol} · {item.spec.workload.candidateCount} candidates · {item.spec.workload.foldCount} folds</span><span>{dateTime(item.timestamps.createdAt)} · {shortRunId(item.id)}</span><code>{item.specHash.slice(0, 14)}</code></button>)}</div>
      {!experiments.length && <div className="empty-card-state"><p>No experiments yet</p><span>Preview and launch a bounded grid above.</span></div>}
    </section>
  </div>
}

export default ExperimentLab
