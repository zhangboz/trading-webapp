import { useCallback, useEffect, useMemo, useState } from 'react'
import { getBacktest, listBacktests, reproduceBacktest } from '../services/api'
import { reproductionRelationship, shortRunId } from '../utils/runIdentity'
import { SourceBadge } from './DatasetWorkbench'

function percent(value) {
  return value == null ? 'n/a' : `${(Number(value) * 100).toFixed(2)}%`
}

function money(value) {
  return value == null ? 'n/a' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value)
}

function timestamp(value) {
  if (!value) return 'unknown time'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value))
}

function Sparkline({ values, color, label, invert = false }) {
  const path = useMemo(() => {
    if (!values?.length) return ''
    const normalized = values.map(Number)
    const minimum = Math.min(...normalized)
    const maximum = Math.max(...normalized)
    const range = maximum - minimum || 1
    return normalized.map((value, index) => {
      const x = normalized.length === 1 ? 0 : index / (normalized.length - 1) * 100
      const ratio = (value - minimum) / range
      const y = (invert ? ratio : 1 - ratio) * 36 + 2
      return `${index === 0 ? 'M' : 'L'} ${x.toFixed(3)} ${y.toFixed(3)}`
    }).join(' ')
  }, [values, invert])
  return (
    <div className="result-chart">
      <span>{label}</span>
      <svg viewBox="0 0 100 40" role="img" aria-label={label} preserveAspectRatio="none">
        <path d={path} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  )
}

function RunHistory({ runs, navigate, loading }) {
  return (
    <section className="run-history card" aria-labelledby="run-history-title">
      <div className="card-heading-row">
        <h2 id="run-history-title" className="card-title">Recent runs</h2>
        <span className="count-badge">{runs.length}</span>
      </div>
      {loading && <p className="workbench-help">Loading runs…</p>}
      {!loading && runs.length === 0 && <div className="empty-card-state"><p>No backtests yet</p><span>Save and run a strategy first.</span></div>}
      <div className="run-history-list">
        {runs.map(run => (
          <button type="button" key={run.id} onClick={() => navigate({ page: 'runs', runId: run.id })}>
            <span className={`run-state run-state-${run.state}`}>{run.state}</span>
            <strong>{run.strategy.name || run.strategy.id} · v{run.strategy.version}</strong>
            <span>{run.symbol} · {run.dateRange.start} to {run.dateRange.end}</span>
            <span>{run.metrics ? `${percent(run.metrics.totalReturn)} return · ${run.metrics.fillCount ?? run.metrics.tradeCount} fills` : run.failure?.message}</span>
            <span>{timestamp(run.timestamps?.createdAt)} · run {shortRunId(run.id)}</span>
            <code>source {run.strategy.contentHash?.slice(0, 12) || 'legacy'}</code>
            <code>dataset {run.data.datasetId || 'legacy-cache'} · snapshot {run.data.snapshot?.id?.slice(0, 16) || 'unavailable'}</code>
            {reproductionRelationship(run) && <span>{reproductionRelationship(run)}</span>}
          </button>
        ))}
      </div>
    </section>
  )
}

function BacktestRuns({ runId, navigate }) {
  const [runs, setRuns] = useState([])
  const [run, setRun] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [reproducing, setReproducing] = useState(false)

  const refreshRuns = useCallback(async () => {
    setLoading(true)
    try {
      setRuns(await listBacktests(50))
      setError(null)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { refreshRuns() }, [refreshRuns])
  useEffect(() => {
    if (!runId) {
      setRun(null)
      return
    }
    setLoading(true)
    getBacktest(runId)
      .then(result => {
        setRun(result)
        setError(null)
      })
      .catch(requestError => setError(requestError.message))
      .finally(() => setLoading(false))
  }, [runId])

  if (!runId) return <RunHistory runs={runs} navigate={navigate} loading={loading} />
  if (loading && !run) return <div className="card workbench-loading">Loading result…</div>
  if (error) return <div className="error-message">{error}</div>
  if (!run) return null

  const report = run.report
  const metrics = run.metrics || report?.metrics
  const fills = report?.fills || report?.trades || []
  const equity = report?.histories?.equity || []
  const providerKind = report?.marketData?.dataset?.providerKind || (report?.marketData?.sources?.includes('DEMO') ? 'demo' : null)
  const metricItems = [
    ['Strategy return', percent(metrics?.totalReturn)],
    ['Buy & hold', percent(metrics?.buyAndHoldReturn)],
    ['Max drawdown', percent(metrics?.maximumDrawdown)],
    ['Ending equity', money(metrics?.endingEquity)],
    ['Total fees', money(metrics?.totalFees)],
    ['Fills', String(metrics?.fillCount ?? metrics?.tradeCount ?? 0)],
    ['Completed round trips', String(metrics?.completedRoundTrips ?? 0)],
    ['Win rate', percent(metrics?.winRate)]
  ]

  const reproduce = async () => {
    setReproducing(true)
    setError(null)
    try {
      const next = await reproduceBacktest(run.id)
      await refreshRuns()
      navigate({ page: 'runs', runId: next.id })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setReproducing(false)
    }
  }

  return (
    <article className="run-result card" aria-labelledby="run-result-title">
      <div className="run-result-heading">
        <button type="button" className="back-link" onClick={() => navigate({ page: 'runs' })}>← Run history</button>
        <div>
          <p className="card-title">Dedicated result</p>
          <h2 id="run-result-title">{run.strategy.name} · {run.symbol}</h2>
          <p>Version {run.strategy.version} · <code>{run.strategy.contentHash || 'legacy run (no source snapshot)'}</code></p>
        </div>
        <span className={`run-state run-state-${run.state}`}>{run.state}</span>
      </div>

      <section className={`run-dataset-proof ${providerKind === 'demo' ? 'dataset-identity-demo' : ''}`}>
        {providerKind ? <SourceBadge kind={providerKind} /> : <span className="dataset-source-badge">LEGACY CACHE SNAPSHOT</span>}
        {providerKind === 'demo' && <strong>SYNTHETIC DEMO DATA — NOT REAL MARKET HISTORY</strong>}
        <span>Dataset {run.data.datasetId || report?.marketData?.dataset?.id || 'legacy-cache'}</span>
        <span>Immutable snapshot</span><code>{run.data.snapshot?.id || report?.marketData?.snapshotId}</code>
        <span>Content hash</span><code>{run.data.snapshot?.hash || report?.marketData?.hash}</code>
      </section>

      {error && <div className="error-message">{error}</div>}
      {run.state === 'failed' && <div className="error-message">{run.failure?.code}: {run.failure?.message}</div>}
      {report && (
        <>
          <div className="result-metrics" aria-label="Backtest result metrics">
            {metricItems.map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
          </div>

          <div className="result-context">
            <div><span>Parameters</span><code>{JSON.stringify(run.strategy.parameters)}</code></div>
            <div><span>Date range</span><strong>{run.dateRange.start} → {run.dateRange.end}</strong></div>
            <div><span>Engine</span><strong>{run.engine.id} v{run.engine.version}</strong></div>
            <button type="button" onClick={reproduce} disabled={reproducing || !run.sourceSnapshot}>
              {!run.sourceSnapshot ? 'Legacy run not reproducible' : (reproducing ? 'Reproducing…' : 'Reproduce from snapshot')}
            </button>
          </div>

          <div className="result-charts">
            <Sparkline values={equity.map(point => point.equity)} color="#56d364" label="Equity curve" />
            <Sparkline values={equity.map(point => point.drawdown)} color="#ff7b72" label="Drawdown" invert />
          </div>

          <section className="fill-ledger" aria-labelledby="fill-ledger-title">
            <h3 id="fill-ledger-title">Complete fill ledger</h3>
            <div className="strategy-table-wrap">
              <table>
                <thead><tr><th>ID</th><th>Side</th><th>Signal</th><th>Executed</th><th>Qty</th><th>Price</th><th>Fees</th><th>Realized P&amp;L</th></tr></thead>
                <tbody>
                  {fills.length ? fills.map(fill => (
                    <tr key={fill.id}>
                      <td>{fill.id}</td><td className={`trade-side-${fill.side}`}>{fill.side}</td>
                      <td>{fill.signalTimestamp}</td><td>{fill.executedAt}</td><td>{fill.quantity}</td>
                      <td>{money(fill.price)}</td><td>{money(fill.fees.total)}</td><td>{fill.realizedPnl == null ? '—' : money(fill.realizedPnl)}</td>
                    </tr>
                  )) : <tr><td colSpan="8">No fills for this run.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>

          <div className="result-details-grid">
            <details open><summary>Assumptions</summary><ul>{report.assumptions.map(item => <li key={item}>{item}</li>)}</ul></details>
            <details><summary>Data provenance</summary><pre>{JSON.stringify(report.marketData.provenance, null, 2)}</pre></details>
            {report.sourceSnapshot ? (
              <details><summary>Exact source snapshot</summary><p>{report.sourceSnapshot.language} v{report.sourceSnapshot.languageVersion} · {report.sourceSnapshot.contentHash}</p><pre>{report.sourceSnapshot.source}</pre></details>
            ) : (
              <details><summary>Exact source snapshot</summary><p>This legacy v1 run predates source snapshots.</p></details>
            )}
            <details><summary>JSON report</summary><pre>{JSON.stringify(report, null, 2)}</pre></details>
            <details><summary>Markdown report</summary><pre>{report.markdown}</pre></details>
          </div>
        </>
      )}
    </article>
  )
}

export default BacktestRuns
