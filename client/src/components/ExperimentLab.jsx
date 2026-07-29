import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  listResearchUniverses,
  listStrategies,
  previewExperiment
} from '../services/api'
import { shortRunId } from '../utils/runIdentity'
import { DatasetIdentity, SourceBadge } from './DatasetWorkbench'
import { marketDataSourceKind, sourceBadgeLabel } from '../utils/sourceProvenance'
import { downsampleSeries, seriesBounds } from '../utils/chartSeries'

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

function candidateCountForGrid(schema, inputs) {
  return Object.keys(schema?.properties || {}).reduce((count, name) => {
    const values = String(inputs[name] ?? '').split(',').map(item => item.trim()).filter(Boolean)
    return count * Math.max(1, new Set(values).size)
  }, 1)
}

function ParameterValues({ name, definition, value, onChange }) {
  const values = String(value || '').split(',').map(item => item.trim()).filter(Boolean)
  const [draft, setDraft] = useState(definition.type === 'boolean' ? 'true' : '')

  const add = () => {
    const raw = String(draft).trim()
    if (!raw) return
    let normalized = raw
    if (definition.type === 'boolean') {
      normalized = raw.toLowerCase()
      if (!['true', 'false'].includes(normalized)) return
    } else {
      const parsed = Number(raw)
      if (!Number.isFinite(parsed)) return
      if (definition.type === 'integer' && !Number.isInteger(parsed)) return
      if (definition.minimum != null && parsed < definition.minimum) return
      if (definition.maximum != null && parsed > definition.maximum) return
      normalized = String(parsed)
    }
    if (!values.includes(normalized)) onChange([...values, normalized].join(', '))
    if (definition.type !== 'boolean') setDraft('')
  }

  const remove = removed => {
    if (values.length <= 1) return
    onChange(values.filter(item => item !== removed).join(', '))
  }

  return (
    <div className="parameter-chip-editor">
      <div className="parameter-chip-heading">
        <div>
          <strong>{name.replaceAll('_', ' ')}</strong>
          <span>Default: {String(definition.default)}</span>
        </div>
        <span>{values.length} value{values.length === 1 ? '' : 's'}</span>
      </div>
      <div className="parameter-chips" aria-label={`${name} test values`}>
        {values.map(item => (
          <button
            type="button"
            key={item}
            className="parameter-chip"
            onClick={() => remove(item)}
            disabled={values.length <= 1}
            aria-label={values.length <= 1 ? `${item}, at least one value is required` : `Remove ${item}`}
            title={values.length <= 1 ? 'At least one value is required' : 'Remove value'}
          >
            {item}<span aria-hidden="true">×</span>
          </button>
        ))}
      </div>
      <div className="parameter-chip-add">
        {definition.type === 'boolean' ? (
          <select value={draft} onChange={event => setDraft(event.target.value)} aria-label={`New ${name} value`}>
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        ) : (
          <input
            type="number"
            step={definition.type === 'integer' ? 1 : 'any'}
            min={definition.minimum}
            max={definition.maximum}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                add()
              }
            }}
            placeholder="Add value"
            aria-label={`New ${name} value`}
          />
        )}
        <button type="button" onClick={add}>Add</button>
      </div>
    </div>
  )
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
    const sampled = downsampleSeries(values)
    const bounds = seriesBounds(sampled)
    if (!bounds) return ''
    const { minimum, maximum } = bounds
    const range = maximum - minimum || 1
    return sampled.map((point, index) => {
      const x = point.index / (values.length - 1) * 100
      const y = 38 - (point.value - minimum) / range * 34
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
    'experiment-protocol': 'Experiment protocol',
    'research-protocol': 'Preregistered research protocol',
    'out-of-sample-panel': 'Out-of-sample panel',
    'cost-stress-panel': 'Panel cost stress',
    'locked-test-panel': 'Untouched panel',
    'model-assumption': 'Model assumption',
    'out-of-sample-member': 'Out-of-sample asset'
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

function PanelSummary({ summary, label }) {
  if (!summary) return null
  return (
    <section className="experiment-metric-section" aria-label={label}>
      <h3>{label}</h3>
      <p className="panel-metric-boundary">Cross-sectional panel evidence. These medians and breadth counts are not a portfolio return.</p>
      <div className="experiment-metrics">
        <div><span>Category-balanced median excess</span><strong>{percent(summary.categoryBalancedMedianExcessReturn)}</strong></div>
        <div><span>Beat benchmark</span><strong>{summary.benchmarkWinCount ?? 0} / {summary.memberCount ?? 0} assets</strong></div>
        <div><span>Benchmark win breadth</span><strong>{percent(summary.benchmarkWinShare)}</strong></div>
        <div><span>Median drawdown</span><strong>{percent(summary.medianMaximumDrawdown)}</strong></div>
        <div><span>Worst member drawdown</span><strong>{percent(summary.worstMaximumDrawdown)}</strong></div>
        <div><span>Median Sharpe</span><strong>{number(summary.medianSharpeRatio)}</strong></div>
        <div><span>Assets represented</span><strong>{summary.memberCount ?? 0}</strong></div>
        <div><span>Categories represented</span><strong>{summary.categoryCount ?? 0}</strong></div>
      </div>
    </section>
  )
}

function PanelExperimentResult({ experiment, report, source, navigate }) {
  const { result, spec } = experiment
  const headline = result.lockedTest?.panel || result.outOfSample?.panel
  const categories = result.lockedTest?.categories || result.outOfSample?.categories || []
  const warnings = result.warnings || []
  const excess = headline?.categoryBalancedMedianExcessReturn == null ? Number.NaN : Number(headline.categoryBalancedMedianExcessReturn)
  const breadth = headline?.benchmarkWinShare == null ? Number.NaN : Number(headline.benchmarkWinShare)
  const conclusion = Number.isFinite(excess)
    ? `${excess >= 0 ? 'Positive' : 'Negative'} cross-asset excess evidence: ${Math.abs(excess * 100).toFixed(2)} percentage points ${excess >= 0 ? 'above' : 'below'} benchmark at the category-balanced median`
    : 'Cross-asset benchmark evidence is unavailable'
  const members = spec.universe?.members || []
  const folds = result.folds || []
  const symbols = members.map(item => item.symbol)
  const cell = (fold, symbol) => {
    const item = fold.validation?.members?.find(member => member.symbol === symbol)
    return item?.metrics?.excessReturn
  }
  const cellColor = value => {
    if (!Number.isFinite(Number(value))) return 'rgba(255,255,255,0.035)'
    const bounded = Math.max(-0.25, Math.min(0.25, Number(value)))
    const ratio = (bounded + 0.25) / 0.5
    return `hsl(${4 + ratio * 126} 48% ${18 + Math.abs(ratio - 0.5) * 18}%)`
  }

  return (
    <div className="experiment-result-stack panel-result-stack">
      <section className={`experiment-result-hero ${excess >= 0 ? 'result-hero-positive' : 'result-hero-negative'}`}>
        <div>
          <p className="workflow-eyebrow">Panel robustness result · {spec.universe?.label || spec.universe?.id}</p>
          <h2>{conclusion}.</h2>
          <p>{Number.isFinite(breadth) ? `${(breadth * 100).toFixed(0)}% of assets beat their own buy-and-hold benchmark.` : ''} {warnings.length ? `${warnings.length} caution${warnings.length === 1 ? '' : 's'} need review.` : 'No automated warning was generated.'}</p>
          <span><SourceBadge kind="real-provider" /> Global parameters · common sessions · category-balanced selection</span>
        </div>
      </section>

      <PanelSummary summary={result.outOfSample?.panel} label="Walk-forward panel outcome" />
      {result.lockedTest && <PanelSummary summary={result.lockedTest.panel} label="Untouched final panel outcome" />}
      {result.lockedTest?.conservative?.panel && <PanelSummary summary={result.lockedTest.conservative.panel} label="Untouched panel under conservative costs" />}

      <section className="experiment-next-action">
        <div><p className="card-title">Decision rule</p><h3>{spec.decisionRule}</h3><p>Hypothesis: {spec.hypothesis}</p></div>
        <div className="result-actions">
          <button type="button" className="primary-action" onClick={() => navigate({ page: 'experiments', strategyId: spec.strategy.id, version: spec.strategy.version, universeId: spec.universe?.definitionId || spec.universe?.id, universeSnapshotId: spec.universe?.snapshotId, workflowStep: 'robustness' })}>Test another hypothesis</button>
          <button type="button" onClick={() => navigate({ page: 'strategies', strategyId: spec.strategy.id, version: spec.strategy.version, workflowStep: 'strategy' })}>Open strategy</button>
        </div>
      </section>

      <section className="experiment-evidence-card">
        <div className="section-heading-inline"><div><p className="card-title">Breadth by category</p><h3>Where did the evidence hold up?</h3></div><span className="count-badge">{categories.length}</span></div>
        <div className="strategy-table-wrap"><table><thead><tr><th>Category</th><th>Median excess</th><th>Beat benchmark</th><th>Median drawdown</th><th>Median Sharpe</th></tr></thead><tbody>{categories.map(item => <tr key={item.category}><td>{item.category.replaceAll('-', ' ')}</td><td>{percent(item.medianExcessReturn)}</td><td>{item.benchmarkWinCount} / {item.memberCount} · {percent(item.benchmarkWinShare)}</td><td>{percent(item.medianMaximumDrawdown)}</td><td>{number(item.medianSharpeRatio)}</td></tr>)}</tbody></table></div>
      </section>

      {result.lockedTest?.members?.length > 0 && <section className="experiment-evidence-card">
        <div className="section-heading-inline"><div><p className="card-title">Untouched asset evidence</p><h3>Which assets carried—or contradicted—the final result?</h3></div><span className="count-badge">{result.lockedTest.members.length}</span></div>
        <div className="strategy-table-wrap"><table><thead><tr><th>Asset</th><th>Category</th><th>Return</th><th>Benchmark</th><th>Excess</th><th>Drawdown</th><th>Sharpe</th></tr></thead><tbody>{result.lockedTest.members.map(item => <tr key={item.symbol}><td><strong>{item.symbol}</strong></td><td>{item.category.replaceAll('-', ' ')}</td><td>{percent(item.metrics?.totalReturn)}</td><td>{percent(item.metrics?.buyAndHoldReturn)}</td><td>{percent(item.metrics?.excessReturn)}</td><td>{percent(item.metrics?.maximumDrawdown)}</td><td>{number(item.metrics?.sharpeRatio)}</td></tr>)}</tbody></table></div>
      </section>}

      <section className="experiment-evidence-card">
        <div className="section-heading-inline"><div><p className="card-title">Asset × fold evidence</p><h3>Excess return across validation windows</h3></div><span className="count-badge">{folds.length} folds</span></div>
        <div className="panel-fold-heatmap" style={{ '--panel-fold-columns': Math.max(1, folds.length) }}>
          <div className="panel-heatmap-corner">Asset</div>
          {folds.map(fold => <div key={`head-${fold.fold}`} className="panel-heatmap-head">Fold {fold.fold}</div>)}
          {symbols.flatMap(symbol => [
            <div key={`${symbol}-label`} className="panel-heatmap-symbol">{symbol}</div>,
            ...folds.map(fold => {
              const value = cell(fold, symbol)
              return <div key={`${symbol}-${fold.fold}`} className="panel-heatmap-cell" style={{ background: cellColor(value) }} title={`${symbol}, fold ${fold.fold}: ${percent(value)}`}>{percent(value)}</div>
            })
          ])}
        </div>
      </section>

      <section className="experiment-cost-grid">
        <div><p className="card-title">Parameter stability</p><h3>Did the same global settings keep winning?</h3><p>{result.parameterStability?.uniqueSelections ?? 'n/a'} distinct selections across folds</p><p>Dominant share: <strong>{percent(result.parameterStability?.dominantShare)}</strong></p><code>{JSON.stringify(result.selected?.parameters || {})}</code></div>
        <div><p className="card-title">Cost sensitivity</p><h3>Did conservative costs weaken breadth?</h3>{result.costComparison ? <><p>Expected-cost excess: <strong>{percent(result.costComparison.selection?.categoryBalancedMedianExcessReturn)}</strong></p><p>Conservative-cost excess: <strong>{percent(result.costComparison.conservative?.categoryBalancedMedianExcessReturn)}</strong></p></> : <p>No separate cost comparison was produced.</p>}</div>
      </section>

      <section className={warnings.length ? 'experiment-warning-panel has-warnings' : 'experiment-warning-panel'}>
        <div className="section-heading-inline"><div><p className="card-title">What should I distrust?</p><h3>{warnings.length ? `${warnings.length} panel cautions` : 'No automated warnings'}</h3></div><span className="count-badge">{warnings.length}</span></div>
        {warnings.map(warning => <article key={`${warning.code}-${JSON.stringify(warning.scope)}`}><span className="warning-scope">{warningScopeLabel(warning.scope)}</span><strong>{warning.message}</strong><details><summary>Technical warning evidence</summary><pre>{JSON.stringify(warning.evidence || {}, null, 2)}</pre></details></article>)}
        {!warnings.length && <p>Cross-sectional medians can still hide asset-level weakness, data-mining, or future regime changes.</p>}
      </section>

      <details className="technical-evidence"><summary><span>Technical evidence</span><small>Universe membership, snapshot hashes, source, child evaluations, and reports</small></summary><div className="technical-evidence-content"><section className="experiment-dataset-proof"><SourceBadge kind="real-provider" /><span>{members.length} members · {spec.universe?.categories?.length || new Set(members.map(item => item.category)).size} categories · common sessions only</span><code>{spec.universe?.snapshotId}</code><code>{spec.universe?.hash}</code></section><section className="experiment-detail-grid"><details><summary>Immutable specification</summary><pre>{JSON.stringify(spec, null, 2)}</pre></details><details><summary>Strategy source</summary><pre>{source?.source || 'Source unavailable.'}</pre></details><ChildEvaluationPager experimentId={experiment.id} total={result.evaluationCount || result.evaluations?.length || 0} /><details><summary>Markdown report</summary><pre>{report?.markdown || 'Report unavailable.'}</pre></details></section></div></details>
      <p className="research-performance-disclaimer">Panel medians and breadth are historical robustness evidence, not portfolio performance or an investment recommendation.</p>
    </div>
  )
}

function ExperimentResult({ experiment, report, source, navigate }) {
  const result = experiment.result
  const spec = experiment.spec
  if (spec.type === 'panel-walk-forward') {
    return <PanelExperimentResult experiment={experiment} report={report} source={source} navigate={navigate} />
  }
  const providerKind = marketDataSourceKind(spec.marketData)
  const datasetEvidence = spec.marketData.dataset
  const tiingoCacheEvidence = datasetEvidence?.providerId === 'tiingo-eod' ? datasetEvidence.providerMetadata?.cache : null
  const headline = result.outOfSample?.metrics || result.selected?.metrics || null
  const equity = result.outOfSample?.histories?.equity || result.selected?.histories?.equity || []
  const warnings = result.warnings || []
  const excess = Number(headline?.excessReturn)
  const comparison = !Number.isFinite(excess)
    ? { tone: 'neutral', title: 'Benchmark comparison is unavailable' }
    : excess > 0.0000001
      ? { tone: 'positive', title: `Beat buy-and-hold by ${(excess * 100).toFixed(2)} percentage points` }
      : excess < -0.0000001
        ? { tone: 'negative', title: `Trailed buy-and-hold by ${Math.abs(excess * 100).toFixed(2)} percentage points` }
        : { tone: 'neutral', title: 'Matched buy-and-hold' }
  const evidenceKind = spec.type === 'walk-forward' ? 'out-of-sample windows' : 'one in-sample period'
  const nextAction = spec.type === 'walk-forward'
    ? (warnings.length
      ? 'Review the cautions below, then widen the data or reduce the parameter grid before relying on the result.'
      : 'Challenge the result on another dataset or with more conservative costs before relying on it.')
    : 'Run a walk-forward study next. A parameter sweep can show sensitivity, but it cannot prove the selected settings generalize.'
  const context = {
    strategyId: spec.strategy.id,
    version: spec.strategy.version,
    datasetId: spec.marketData.datasetId || datasetEvidence?.id,
    snapshotId: spec.marketData.snapshotId,
    experimentId: experiment.id
  }

  return (
    <div className="experiment-result-stack">
      <section className={`experiment-result-hero result-hero-${comparison.tone}`}>
        <div>
          <p className="workflow-eyebrow">Robustness result · {spec.marketData.symbol}</p>
          <h2>{comparison.title}.</h2>
          <p>This conclusion uses {evidenceKind}. {warnings.length ? `${warnings.length} caution${warnings.length === 1 ? '' : 's'} could weaken it.` : 'No automated evidence warning was generated.'}</p>
          <span><SourceBadge kind={providerKind} /> {spec.type === 'walk-forward' ? 'Walk-forward validation' : 'Parameter sensitivity sweep'}</span>
        </div>
      </section>

      <MetricGrid metrics={headline} label={spec.type === 'walk-forward' ? 'Out-of-sample outcome' : 'Best in-sample candidate'} />
      {result.lockedTest && <MetricGrid metrics={result.lockedTest.metrics} label="Untouched final test outcome" />}

      <section className="experiment-next-action" aria-labelledby="experiment-next-action-title">
        <div>
          <p className="card-title">Suggested next action</p>
          <h3 id="experiment-next-action-title">{spec.type === 'walk-forward' ? 'Challenge the evidence again' : 'Validate beyond the tuning period'}</h3>
          <p>{nextAction}</p>
        </div>
        <div className="result-actions">
          <button type="button" className="primary-action" onClick={() => navigate({
            page: 'experiments',
            strategyId: context.strategyId,
            version: context.version,
            datasetId: context.datasetId,
            snapshotId: context.snapshotId,
            workflowStep: 'robustness'
          })}>Start another test</button>
          <button type="button" onClick={() => navigate({ page: 'strategies', ...context, workflowStep: 'strategy' })}>Open strategy</button>
        </div>
      </section>

      <section className={warnings.length ? 'experiment-warning-panel has-warnings' : 'experiment-warning-panel'} aria-labelledby="robustness-warnings">
        <div className="section-heading-inline">
          <div>
            <p className="card-title">What should I distrust?</p>
            <h3 id="robustness-warnings">{warnings.length ? `${warnings.length} caution${warnings.length === 1 ? '' : 's'} affect this result` : 'No automated warnings'}</h3>
          </div>
          <span className="count-badge">{warnings.length}</span>
        </div>
        {warnings.length ? warnings.map(warning => (
          <article key={`${warning.code}-${JSON.stringify(warning.scope)}-${JSON.stringify(warning.evidence)}`}>
            <span className="warning-scope">{warningScopeLabel(warning.scope)}</span>
            <strong>{warning.message}</strong>
            <details>
              <summary>Technical warning evidence</summary>
              <p>{warning.code.replaceAll('_', ' ')}</p>
              <pre>{JSON.stringify(warning.evidence || {}, null, 2)}</pre>
            </details>
          </article>
        )) : <p>Automated checks found no obvious evidence gap. Historical performance can still fail in live markets.</p>}
      </section>

      <CandidateEvidence result={result} spec={spec} />

      {(result.folds || []).length > 0 && (
        <section className="experiment-evidence-card">
          <p className="card-title">Chronological validation</p>
          <h3>How settings held up from one period to the next</h3>
          <div className="strategy-table-wrap">
            <table>
              <thead><tr><th>Fold</th><th>Training range</th><th>Validation range</th><th>Selected parameters</th><th>Train objective</th><th>Validation objective</th><th>Degradation</th></tr></thead>
              <tbody>{result.folds.map(fold => (
                <tr key={fold.fold}>
                  <td>{fold.fold}</td>
                  <td>{fold.windows.training.firstTimestamp.slice(0, 10)} → {fold.windows.training.lastTimestamp.slice(0, 10)}</td>
                  <td>{fold.windows.validation.firstTimestamp.slice(0, 10)} → {fold.windows.validation.lastTimestamp.slice(0, 10)}</td>
                  <td><code>{JSON.stringify(fold.selectedParameters)}</code></td>
                  <td>{number(fold.training.objectiveValue, 4)}</td>
                  <td>{number(fold.validation.objectiveValue, 4)}</td>
                  <td>{percent(fold.degradation.relative)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}

      <section className="experiment-cost-grid">
        <div>
          <p className="card-title">Cost stress</p>
          <h3>Did higher costs erase the result?</h3>
          {result.costComparison ? (
            <>
              <p>Baseline return: <strong>{percent(result.costComparison.selection.totalReturn)}</strong></p>
              <p>Conservative-cost return: <strong>{percent(result.costComparison.conservative.totalReturn)}</strong></p>
            </>
          ) : <p>The selection and stress cost assumptions were identical.</p>}
        </div>
        <div>
          <p className="card-title">Parameter stability</p>
          <h3>Did the same settings keep winning?</h3>
          {result.parameterStability ? (
            <>
              <p>{result.parameterStability.uniqueSelections} distinct selections across folds</p>
              <p>Most common selection share: <strong>{percent(result.parameterStability.dominantShare)}</strong></p>
              <code>{JSON.stringify(result.parameterStability.finalParameters)}</code>
            </>
          ) : <p>This check requires multiple chronological folds.</p>}
        </div>
      </section>

      <section className="experiment-evidence-card">
        <p className="card-title">Historical path</p>
        <h3>Equity and drawdown evidence</h3>
        <div className="experiment-chart-grid">
          <MiniLine points={equity} label="Equity path" />
          <MiniLine points={equity} field="drawdown" label="Drawdown path" />
        </div>
      </section>

      <details className="technical-evidence">
        <summary>
          <span>Technical evidence</span>
          <small>Dataset proof, hashes, source, child evaluations, and raw reports</small>
        </summary>
        <div className="technical-evidence-content">
          <section className={`experiment-dataset-proof ${providerKind === 'demo' ? 'dataset-identity-demo' : ''}`}>
            <SourceBadge kind={providerKind} />
            {providerKind === 'demo' && <strong>Synthetic demo data — not real market history</strong>}
            <span>{spec.marketData.symbol} · {spec.marketData.timeframe} · {spec.marketData.barCount.toLocaleString()} bars</span>
            <code>{spec.marketData.snapshotId}</code>
            <code>{spec.marketData.hash}</code>
            {datasetEvidence?.providerId === 'tiingo-eod' && (
              <>
                <span>Tiingo · {datasetEvidence.adjustmentStatus} · retrieved {datasetEvidence.retrievedAt}</span>
                <span>{spec.marketData.firstTimestamp?.slice(0, 10)} → {spec.marketData.lastTimestamp?.slice(0, 10)}</span>
                <span>Acquisition cache: {tiingoCacheEvidence?.status || 'recorded'} · {tiingoCacheEvidence?.upstreamRequestCount ?? 0} upstream call(s)</span>
              </>
            )}
          </section>
          <section className="experiment-detail-grid">
            <details><summary>Exact research identity</summary><dl><dt>Strategy source hash</dt><dd><code>{spec.strategy.contentHash}</code></dd><dt>Canonical AST hash</dt><dd><code>{spec.strategy.astHash}</code></dd><dt>Dataset snapshot</dt><dd><code>{spec.marketData.snapshotId}</code></dd><dt>Dataset hash</dt><dd><code>{spec.marketData.hash}</code></dd><dt>Experiment spec hash</dt><dd><code>{spec.hash}</code></dd></dl></details>
            <details><summary>Strategy source</summary><pre>{source?.source || 'Source unavailable.'}</pre></details>
            <details><summary>Settings and immutable spec</summary><pre>{JSON.stringify(spec, null, 2)}</pre></details>
            <ChildEvaluationPager experimentId={experiment.id} total={result.evaluationCount} />
            <details><summary>Raw JSON</summary><pre>{JSON.stringify(result, null, 2)}</pre></details>
            <details><summary>Markdown report</summary><pre>{report?.markdown || 'Report unavailable.'}</pre></details>
          </section>
        </div>
      </details>
      <p className="research-performance-disclaimer">Historical experiment profitability is not evidence of future profit.</p>
    </div>
  )
}

function ExperimentDetail({ experimentId, navigate }) {
  const requestGeneration = useRef(0)
  const activeExperimentId = useRef(experimentId)
  const [experiment, setExperiment] = useState(null)
  const [report, setReport] = useState(null)
  const [source, setSource] = useState(null)
  const [error, setError] = useState(null)

  const refresh = useCallback(async () => {
    const requestId = requestGeneration.current + 1
    requestGeneration.current = requestId
    try {
      const status = await getExperimentStatus(experimentId)
      if (requestGeneration.current !== requestId) return null
      if (status.state === 'completed') {
        const [current, nextReport] = await Promise.all([
          getExperiment(experimentId),
          getExperimentReport(experimentId),
        ])
        const nextSource = await getStrategyVersion(current.spec.strategy.id, current.spec.strategy.version)
        if (requestGeneration.current !== requestId) return null
        setExperiment(current)
        setReport(nextReport)
        setSource(nextSource)
        setError(null)
        return current
      }
      setExperiment(status)
      setError(null)
      return status
    } catch (requestError) {
      if (requestGeneration.current === requestId) setError(requestError.message)
      return null
    }
  }, [experimentId])

  useEffect(() => {
    activeExperimentId.current = experimentId
    return () => {
      if (activeExperimentId.current === experimentId) activeExperimentId.current = null
    }
  }, [experimentId])

  useEffect(() => {
    let active = true
    let timer
    requestGeneration.current += 1
    setExperiment(null)
    setReport(null)
    setSource(null)
    setError(null)
    const poll = async () => {
      const current = await refresh()
      if (active && current && !terminalStates.has(current.state)) timer = setTimeout(poll, 600)
    }
    poll()
    return () => {
      active = false
      requestGeneration.current += 1
      clearTimeout(timer)
    }
  }, [refresh])

  const cancel = async () => {
    const cancelledExperimentId = experimentId
    try {
      const cancelled = await cancelExperiment(experimentId)
      if (activeExperimentId.current === cancelledExperimentId) setExperiment(cancelled)
    } catch (requestError) {
      if (activeExperimentId.current === cancelledExperimentId) setError(requestError.message)
    }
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
      ? <ExperimentResult experiment={experiment} report={report} source={source} navigate={navigate} />
      : <div className="card workbench-loading">Loading completed experiment evidence…</div>)}
  </div>
}

function ExperimentBuilder({ onCreated, navigate, route = {} }) {
  const [mode, setMode] = useState('quick')
  const [scope, setScope] = useState(route.universeId || route.universeSnapshotId ? 'universe' : 'dataset')
  const [strategies, setStrategies] = useState([])
  const [datasets, setDatasets] = useState([])
  const [universeCatalog, setUniverseCatalog] = useState({ definitions: [], snapshots: [] })
  const [datasetId, setDatasetId] = useState('')
  const [universeId, setUniverseId] = useState(route.universeId || 'cross-asset-etf-core-v1')
  const [strategyId, setStrategyId] = useState('')
  const [strategy, setStrategy] = useState(null)
  const [grid, setGrid] = useState({})
  const [form, setForm] = useState({
    startingCash: '10000',
    type: 'walk-forward', objective: 'excess-return', selectionProfile: 'baseline', stressProfile: 'conservative',
    walkMode: 'rolling', trainingBars: '756', validationBars: '252', stepBars: '252', lockedTestBars: '504',
    hypothesis: 'One global parameter set should show positive benchmark-relative evidence across independent asset categories.',
    decisionRule: 'Proceed only if the untouched panel has positive category-balanced median excess return and at least half of members beat buy-and-hold.',
    cashProxy: 'zero'
  })
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)

  useEffect(() => {
    let active = true
    listStrategies().then(items => {
      if (!active) return
      setStrategies(items)
      const contextual = items.find(item => item.id === route.strategyId)
      setStrategyId(contextual?.id || items.find(item => item.id === 'sma-crossover')?.id || items[0]?.id || '')
    }).catch(requestError => {
      if (active) setError(requestError.message)
    })
    return () => { active = false }
  }, [route.strategyId])

  useEffect(() => {
    let active = true
    listDatasets().then(items => {
      if (!active) return
      setDatasets(items)
      const contextual = items.find(item => item.id === route.datasetId)
      const preferred = contextual || items.find(item => item.provider.kind !== 'demo') || items[0]
      setDatasetId(preferred?.id || '')
    }).catch(requestError => {
      if (active) setError(requestError.message)
    })
    return () => { active = false }
  }, [route.datasetId])

  useEffect(() => {
    let active = true
    listResearchUniverses().then(catalog => {
      if (!active) return
      setUniverseCatalog(catalog)
      const contextual = catalog.definitions?.find(item => item.id === route.universeId)
      const preferred = contextual || catalog.definitions?.find(item => item.id === 'cross-asset-etf-core-v1') || catalog.definitions?.[0]
      if (preferred) setUniverseId(preferred.id)
      const hasReadyUniverse = catalog.snapshots?.some(item => (item.definitionId || item.definition?.id) === preferred?.id)
      if ((route.universeId || route.universeSnapshotId || hasReadyUniverse) && !route.datasetId) setScope('universe')
    }).catch(requestError => {
      if (active) setError(requestError.message)
    })
    return () => { active = false }
  }, [route.datasetId, route.universeId, route.universeSnapshotId])

  useEffect(() => {
    const selected = strategies.find(item => item.id === strategyId)
    if (!selected) return
    let active = true
    setStrategy(null)
    setGrid({})
    setPreview(null)
    const contextualVersion = selected.id === route.strategyId && route.version
      ? Number(route.version)
      : selected.latestVersion
    getStrategyVersion(selected.id, contextualVersion).then(item => {
      if (!active) return
      setStrategy(item)
      setGrid(gridDefaults(item.parameterSchema))
    }).catch(requestError => {
      if (active) setError(requestError.message)
    })
    return () => { active = false }
  }, [strategies, strategyId, route.strategyId, route.version])

  const selectedDataset = datasets.find(item => item.id === datasetId) || null
  const selectedUniverse = universeCatalog.definitions.find(item => item.id === universeId) || null
  const selectedUniverseSnapshot = universeCatalog.snapshots.find(item => (
    item.id === route.universeSnapshotId
      || ((item.definitionId || item.definition?.id) === universeId && (!route.universeSnapshotId || item.id === route.universeSnapshotId))
  )) || null
  const candidateCount = useMemo(
    () => candidateCountForGrid(strategy?.parameterSchema, grid),
    [strategy?.parameterSchema, grid]
  )
  const updateForm = (field, value) => {
    setForm(previous => ({ ...previous, [field]: value }))
    setPreview(null)
    setError(null)
  }

  const buildInput = () => {
    if (!strategy) throw new Error('Choose a saved strategy version')
    if (scope === 'dataset' && !selectedDataset?.currentSnapshot?.id) throw new Error('Choose a persisted immutable dataset snapshot')
    if (scope === 'universe' && !selectedUniverseSnapshot?.id) throw new Error('Choose a universe with a complete immutable snapshot')
    const type = scope === 'universe' ? 'panel-walk-forward' : (mode === 'quick' ? 'walk-forward' : form.type)
    return {
      type,
      strategyId: strategy.id,
      strategyVersion: strategy.version,
      ...(scope === 'universe'
        ? {
            universeSnapshotId: selectedUniverseSnapshot.id,
            hypothesis: form.hypothesis,
            decisionRule: form.decisionRule,
            ...(form.cashProxy === 'BIL'
              ? { cashProxy: { mode: 'risk-context-only', symbol: 'BIL' } }
              : {})
          }
        : { marketDataSnapshotId: selectedDataset.currentSnapshot.id }),
      startingCash: Number(form.startingCash),
      searchSpace: parseGrid(strategy.parameterSchema, grid),
      objective: scope === 'universe' ? 'excess-return' : form.objective,
      executionProfiles: { selection: form.selectionProfile, stress: form.stressProfile },
      ...(type !== 'parameter-sweep' ? { validation: {
        mode: scope === 'universe' ? 'rolling' : form.walkMode,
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

  const setGridValues = (name, value) => {
    setGrid(previous => ({ ...previous, [name]: value }))
    setPreview(null)
    setError(null)
  }

  const validationType = scope === 'universe' ? 'panel-walk-forward' : (mode === 'quick' ? 'walk-forward' : form.type)

  return (
    <section className="experiment-builder card">
      <div className="experiment-builder-heading">
        <div>
          <p className="workflow-eyebrow">Robustness</p>
          <h2>Challenge a promising backtest</h2>
          <p>Try nearby settings on later, unseen periods. This helps reveal results that only worked by accident.</p>
        </div>
        <div className="experiment-mode-switch" role="group" aria-label="Experiment setup mode">
          <button type="button" className={mode === 'quick' ? 'active' : ''} aria-pressed={mode === 'quick'} onClick={() => { setMode('quick'); setPreview(null); setError(null) }}>Guided setup</button>
          <button type="button" className={mode === 'advanced' ? 'active' : ''} aria-pressed={mode === 'advanced'} onClick={() => { setMode('advanced'); setPreview(null); setError(null) }}>Advanced controls</button>
        </div>
      </div>
      {error && <div className="error-message">{error}</div>}

      <section className="experiment-builder-section" aria-labelledby="experiment-setup-title">
        <div className="experiment-section-heading">
          <span>1</span>
          <div><h3 id="experiment-setup-title">Setup</h3><p>Choose what to test and which result should win.</p></div>
        </div>
        <div className="experiment-scope-switch" role="group" aria-label="Research scope">
          <button type="button" className={scope === 'universe' ? 'active' : ''} aria-pressed={scope === 'universe'} onClick={() => {
            setScope('universe')
            setForm(previous => ({ ...previous, objective: 'excess-return', trainingBars: '756', validationBars: '252', stepBars: '252', lockedTestBars: '504' }))
            setPreview(null); setError(null)
          }}>Across a named universe</button>
          <button type="button" className={scope === 'dataset' ? 'active' : ''} aria-pressed={scope === 'dataset'} onClick={() => {
            setScope('dataset')
            setForm(previous => ({ ...previous, trainingBars: '126', validationBars: '42', stepBars: '42', lockedTestBars: '42' }))
            setPreview(null); setError(null)
          }}>One dataset</button>
        </div>
        <div className="experiment-form-grid">
          {scope === 'dataset' ? <label className="experiment-dataset-select">
            <span>Dataset</span>
            <select value={datasetId} onChange={event => {
              const nextDatasetId = event.target.value
              const nextDataset = datasets.find(item => item.id === nextDatasetId)
              setDatasetId(nextDatasetId)
              setPreview(null)
              setError(null)
              navigate({
                page: 'experiments',
                strategyId: strategy?.id || strategyId || undefined,
                version: strategy?.version || route.version,
                datasetId: nextDatasetId || undefined,
                snapshotId: nextDataset?.currentSnapshot?.id,
                fromRun: route.fromRun,
                workflowStep: 'robustness'
              })
            }}>
              <option value="">Choose a dataset</option>
              {datasets.map(item => (
                <option key={item.id} value={item.id} disabled={!item.currentSnapshot?.id}>
                  [{sourceBadgeLabel(item.provider.kind)}] {item.name} · {item.symbol} {item.timeframe}{item.currentSnapshot?.id ? '' : ' · add data first'}
                </option>
              ))}
            </select>
          </label> : <label className="experiment-dataset-select">
            <span>Named research universe</span>
            <select value={universeId} onChange={event => {
              const nextUniverseId = event.target.value
              const nextSnapshot = universeCatalog.snapshots.find(item => (item.definitionId || item.definition?.id) === nextUniverseId)
              setUniverseId(nextUniverseId)
              setPreview(null)
              setError(null)
              navigate({
                page: 'experiments',
                strategyId: strategy?.id || strategyId || undefined,
                version: strategy?.version || route.version,
                universeId: nextUniverseId,
                universeSnapshotId: nextSnapshot?.id,
                fromRun: route.fromRun,
                workflowStep: 'robustness'
              })
            }}>
              <option value="">Choose a universe</option>
              {universeCatalog.definitions.map(item => {
                const snapshot = universeCatalog.snapshots.find(candidate => (candidate.definitionId || candidate.definition?.id) === item.id)
                return <option key={item.id} value={item.id} disabled={!snapshot}>{item.name} · {item.members.length} assets{snapshot ? '' : ' · acquire data first'}</option>
              })}
            </select>
          </label>}
          <label>
            <span>Saved strategy</span>
            <select value={strategyId} onChange={event => {
              const nextStrategyId = event.target.value
              const nextStrategy = strategies.find(item => item.id === nextStrategyId)
              setStrategyId(nextStrategyId)
              setStrategy(null)
              setGrid({})
              setPreview(null)
              setError(null)
              navigate({
                page: 'experiments',
                strategyId: nextStrategyId || undefined,
                version: nextStrategy?.latestVersion,
                ...(scope === 'universe'
                  ? { universeId: universeId || undefined, universeSnapshotId: selectedUniverseSnapshot?.id }
                  : { datasetId: datasetId || undefined, snapshotId: selectedDataset?.currentSnapshot?.id }),
                fromRun: route.fromRun,
                workflowStep: 'robustness'
              })
            }}>
              {strategies.map(item => {
                const displayVersion = item.id === strategyId
                  ? (strategy?.version || (item.id === route.strategyId ? route.version : null) || item.latestVersion)
                  : item.latestVersion
                return <option key={item.id} value={item.id}>{item.name} · v{displayVersion}</option>
              })}
            </select>
          </label>
          <label>
            <span>Starting cash</span>
            <input type="number" min="100" value={form.startingCash} onChange={event => updateForm('startingCash', event.target.value)} />
          </label>
          {scope === 'dataset' && <label>
            <span>Choose the winner by</span>
            <select value={form.objective} onChange={event => updateForm('objective', event.target.value)}>
              <option value="total-return">Highest total return</option>
              <option value="excess-return">Best vs buy-and-hold</option>
              <option value="sharpe-ratio">Best risk-adjusted return</option>
              <option value="calmar-ratio">Best return vs drawdown</option>
            </select>
          </label>}
        </div>
        {scope === 'universe' ? (
          selectedUniverseSnapshot
            ? <div className="experiment-universe-identity"><strong>{selectedUniverse?.name}</strong><span>{selectedUniverseSnapshot.members?.length || selectedUniverse?.members.length} members · {new Set(selectedUniverse?.members.map(item => item.category)).size} categories · immutable snapshot</span><code>{selectedUniverseSnapshot.id}</code></div>
            : <div className="inline-notice">Acquire and verify the named universe in Datasets before running a panel experiment.</div>
        ) : selectedDataset?.currentSnapshot?.id
          ? <DatasetIdentity dataset={selectedDataset} compact />
          : <div className="inline-notice">Choose a ready-to-use dataset, or add data to this dataset before running a robustness test.</div>}
        {scope === 'universe' && <div className="panel-hypothesis-grid">
          <label><span>Hypothesis</span><textarea rows="3" value={form.hypothesis} onChange={event => updateForm('hypothesis', event.target.value)} /></label>
          <label><span>Decision rule</span><textarea rows="3" value={form.decisionRule} onChange={event => updateForm('decisionRule', event.target.value)} /></label>
          <label><span>Cash context</span><select value={form.cashProxy} onChange={event => updateForm('cashProxy', event.target.value)}><option value="zero">Cash earns zero (compatibility)</option><option value="BIL">Include BIL context (cash still earns zero)</option></select></label>
        </div>}
      </section>

      <section className="experiment-builder-section" aria-labelledby="experiment-parameters-title">
        <div className="experiment-section-heading">
          <span>2</span>
          <div><h3 id="experiment-parameters-title">Parameters</h3><p>Test nearby values instead of trusting one lucky setting.</p></div>
          <strong className="candidate-count-live">{candidateCount.toLocaleString()} candidate{candidateCount === 1 ? '' : 's'}</strong>
        </div>
        {scope === 'universe' && candidateCount > 20 && <div className="inline-notice">Panel studies are capped at 20 global parameter candidates. Remove values before previewing.</div>}
        <div className="parameter-chip-grid">
          {Object.entries(strategy?.parameterSchema?.properties || {}).map(([name, definition]) => (
            <ParameterValues
              key={name}
              name={name}
              definition={definition}
              value={grid[name]}
              onChange={value => setGridValues(name, value)}
            />
          ))}
        </div>
      </section>

      <section className="experiment-builder-section" aria-labelledby="experiment-validation-title">
        <div className="experiment-section-heading">
          <span>3</span>
          <div><h3 id="experiment-validation-title">Validation</h3><p>Keep selection periods separate from the periods used to judge them.</p></div>
        </div>
        {mode === 'quick' ? (
          <div className="guided-validation-summary">
            <strong>{scope === 'universe' ? 'Category-balanced panel walk-forward with an untouched final period' : 'Walk-forward validation with an untouched final period'}</strong>
            <p>Each global setting is chosen on {form.trainingBars} common-session bars, judged on the next {form.validationBars} bars, and advanced {form.stepBars} bars at a time. The final {form.lockedTestBars} bars stay locked until selection is complete.</p>
            {scope === 'universe' && <p>Candidate selection uses the median excess return within each asset category, then balances categories equally. Ties favor broader benchmark wins, lower category drawdown, then canonical parameters.</p>}
          </div>
        ) : (
          <div className="experiment-advanced-grid">
            {scope === 'dataset'
              ? <label><span>Protocol</span><select value={form.type} onChange={event => updateForm('type', event.target.value)}><option value="walk-forward">Walk-forward validation</option><option value="parameter-sweep">Single-period sensitivity sweep</option></select></label>
              : <div className="guided-validation-summary"><strong>Panel walk-forward</strong><p>One global parameter set is selected across all categories.</p></div>}
            {(scope === 'universe' || form.type === 'walk-forward') && (
              <>
                <label><span>Window style</span><select value={scope === 'universe' ? 'rolling' : form.walkMode} onChange={event => updateForm('walkMode', event.target.value)} disabled={scope === 'universe'}><option value="rolling">Rolling training</option>{scope === 'dataset' && <option value="expanding">Expanding training</option>}</select></label>
                <label><span>Training bars</span><input type="number" value={form.trainingBars} onChange={event => updateForm('trainingBars', event.target.value)} /></label>
                <label><span>Validation bars</span><input type="number" value={form.validationBars} onChange={event => updateForm('validationBars', event.target.value)} /></label>
                <label><span>Step bars</span><input type="number" value={form.stepBars} onChange={event => updateForm('stepBars', event.target.value)} /></label>
                <label><span>Locked test bars</span><input type="number" value={form.lockedTestBars} onChange={event => updateForm('lockedTestBars', event.target.value)} /></label>
              </>
            )}
          </div>
        )}
        <div className="experiment-cost-controls">
          <label><span>Choose settings using</span><select value={form.selectionProfile} onChange={event => updateForm('selectionProfile', event.target.value)}><option value="baseline">Expected trading costs</option><option value="conservative">Conservative trading costs</option></select></label>
          <label><span>Stress-test using</span><select value={form.stressProfile} onChange={event => updateForm('stressProfile', event.target.value)}><option value="conservative">Higher trading costs</option><option value="baseline">Expected trading costs</option></select></label>
        </div>
      </section>

      <section className="experiment-builder-section experiment-review-section" aria-labelledby="experiment-review-title">
        <div className="experiment-section-heading">
          <span>4</span>
          <div><h3 id="experiment-review-title">Review &amp; Run</h3><p>Preview the workload, then run the exact study you reviewed.</p></div>
        </div>
        <div className="experiment-review-summary">
          <div><span>Strategy</span><strong>{strategy ? `${strategy.name} · v${strategy.version}` : 'Loading…'}</strong></div>
          <div><span>{scope === 'universe' ? 'Universe' : 'Dataset'}</span><strong>{scope === 'universe' ? (selectedUniverse?.name || 'Choose a universe') : (selectedDataset?.name || 'Choose a dataset')}</strong></div>
          <div><span>Protocol</span><strong>{validationType === 'panel-walk-forward' ? 'Panel walk-forward' : validationType === 'walk-forward' ? 'Walk-forward' : 'Sensitivity sweep'}</strong></div>
          <div><span>Candidate settings</span><strong>{candidateCount.toLocaleString()}</strong></div>
        </div>
        {preview && (
          <section className="experiment-preview" aria-live="polite">
            <div><span>Candidates</span><strong>{preview.workload.candidateCount}</strong></div>
            <div><span>Validation folds</span><strong>{preview.workload.foldCount}</strong></div>
            <div><span>Total evaluations</span><strong>{preview.workload.totalEvaluations ?? preview.workload.memberEvaluations}</strong></div>
            <div><span>Untouched final test</span><strong>{preview.workload.lockedTest ? `${preview.workload.lockedTest.barCount} bars` : 'None'}</strong></div>
            <p>{preview.workload.lockedTest ? `The final test covers ${preview.workload.lockedTest.firstTimestamp.slice(0, 10)} to ${preview.workload.lockedTest.lastTimestamp.slice(0, 10)}.` : 'Without an untouched final period, the result will carry a warning.'}</p>
            <details><summary>Preview contract</summary><code>{preview.spec.hash}</code></details>
          </section>
        )}
        <div className="experiment-actions">
          <button type="button" onClick={previewWorkload} disabled={Boolean(busy) || !strategy || candidateCount > (scope === 'universe' ? 20 : 200) || (scope === 'universe' ? !selectedUniverseSnapshot?.id || !form.hypothesis.trim() || !form.decisionRule.trim() : !selectedDataset?.currentSnapshot?.id)}>
            {busy === 'preview' ? 'Checking study…' : (preview ? 'Refresh preview' : 'Preview study')}
          </button>
          <button type="button" className="primary" onClick={launch} disabled={!preview || Boolean(busy)}>
            {busy === 'launch' ? 'Starting…' : 'Run experiment'}
          </button>
        </div>
        {!preview && <p className="action-explanation">Preview the study first so candidate count, validation periods, and total work can be checked before it runs.</p>}
      </section>
    </section>
  )
}

function ExperimentLab({ experimentId, navigate, route = {} }) {
  const [experiments, setExperiments] = useState([])
  const [error, setError] = useState(null)
  const [historyLoading, setHistoryLoading] = useState(true)
  const refresh = useCallback(async () => {
    setHistoryLoading(true)
    try {
      setExperiments(await listExperiments(30))
      setError(null)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setHistoryLoading(false)
    }
  }, [])
  useEffect(() => { if (!experimentId) refresh() }, [experimentId, refresh])
  if (experimentId) return <ExperimentDetail experimentId={experimentId} navigate={navigate} />
  return <div className="experiment-lab-stack">
    {error && <div className="error-message">{error}</div>}
    <ExperimentBuilder route={route} navigate={navigate} onCreated={experiment => navigate({
      page: 'experiments',
      experimentId: experiment.id,
      strategyId: experiment.spec?.strategy?.id,
      datasetId: experiment.spec?.marketData?.datasetId,
      universeId: experiment.spec?.universe?.definitionId || experiment.spec?.universe?.id,
      universeSnapshotId: experiment.spec?.universe?.snapshotId
    })} />
    <section className="experiment-history card"><div className="section-heading-inline"><div><p className="card-title">Research log</p><h2>Recent experiments</h2></div><span className="count-badge">{experiments.length}</span></div>
      {historyLoading && <p className="workbench-help" role="status">Loading experiments…</p>}
      <div className="experiment-history-list">{experiments.map(item => {
        const panel = item.spec.type === 'panel-walk-forward'
        return <button type="button" key={item.id} onClick={() => navigate({ page: 'experiments', experimentId: item.id })}><span className={`run-state run-state-${item.state}`}>{item.state}</span><strong><SourceBadge kind={panel ? 'real-provider' : marketDataSourceKind(item.spec.marketData)} />{item.spec.strategy.id} · {panel ? 'panel walk-forward' : item.spec.type === 'walk-forward' ? 'walk-forward validation' : 'parameter sensitivity'}</strong><span>{panel ? `${item.spec.universe?.label || item.spec.universe?.id} · ${item.spec.universe?.members?.length || 0} assets` : item.spec.marketData.symbol} · {item.spec.workload.candidateCount} candidates · {item.spec.workload.foldCount} folds</span><span>{dateTime(item.timestamps.createdAt)} · {shortRunId(item.id)}</span></button>
      })}</div>
      {!historyLoading && !error && !experiments.length && <div className="empty-card-state"><p>No experiments yet</p><span>Preview and launch a bounded grid above.</span></div>}
    </section>
  </div>
}

export default ExperimentLab
