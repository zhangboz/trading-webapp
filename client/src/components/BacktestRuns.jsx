import { useCallback, useEffect, useMemo, useState } from 'react'
import { getBacktest, listBacktests, reproduceBacktest } from '../services/api'
import { downsampleSeries, seriesBounds } from '../utils/chartSeries'
import { reproductionRelationship, shortRunId } from '../utils/runIdentity'
import { marketDataSourceKind } from '../utils/sourceProvenance'
import { SourceBadge } from './DatasetWorkbench'

const FILL_PAGE_SIZE = 50

function percent(value) {
  return value == null ? 'n/a' : `${(Number(value) * 100).toFixed(2)}%`
}

function number(value, digits = 2) {
  return value == null ? 'n/a' : Number(value).toFixed(digits)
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
    const points = downsampleSeries(values)
    const bounds = seriesBounds(points)
    if (!bounds) return ''
    const { minimum, maximum } = bounds
    const range = maximum - minimum || 1
    const lastIndex = Math.max(1, values.length - 1)
    return points.map((point, index) => {
      const x = point.index / lastIndex * 100
      const value = point.value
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

function FillLedger({ fills }) {
  const [page, setPage] = useState(1)
  const pageCount = Math.max(1, Math.ceil(fills.length / FILL_PAGE_SIZE))
  const visiblePage = Math.min(page, pageCount)
  const visibleFills = fills.slice((visiblePage - 1) * FILL_PAGE_SIZE, visiblePage * FILL_PAGE_SIZE)

  useEffect(() => { setPage(1) }, [fills])

  return (
    <section className="fill-ledger" aria-labelledby="fill-ledger-title">
      <div className="fill-ledger-heading">
        <h3 id="fill-ledger-title">Complete fill ledger</h3>
        {fills.length > FILL_PAGE_SIZE && <span>{fills.length} fills · page {visiblePage} of {pageCount}</span>}
      </div>
      <div className="strategy-table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Side</th><th>Signal</th><th>Executed</th><th>Qty</th><th>Price</th><th>Fees</th><th>Realized P&amp;L</th></tr></thead>
          <tbody>
            {visibleFills.length ? visibleFills.map(fill => (
              <tr key={fill.id}>
                <td>{fill.id}</td><td className={`trade-side-${fill.side}`}>{fill.side}</td>
                <td>{fill.signalTimestamp}</td><td>{fill.executedAt}</td><td>{fill.quantity}</td>
                <td>{money(fill.price)}</td><td>{money(fill.fees.total)}</td><td>{fill.realizedPnl == null ? '—' : money(fill.realizedPnl)}</td>
              </tr>
            )) : <tr><td colSpan="8">No fills for this run.</td></tr>}
          </tbody>
        </table>
      </div>
      {pageCount > 1 && (
        <div className="fill-ledger-pagination" aria-label="Fill ledger pages">
          <button type="button" disabled={visiblePage === 1} onClick={() => setPage(value => Math.max(1, value - 1))}>Previous fills</button>
          <span>Showing {(visiblePage - 1) * FILL_PAGE_SIZE + 1}–{Math.min(visiblePage * FILL_PAGE_SIZE, fills.length)} of {fills.length}</span>
          <button type="button" disabled={visiblePage === pageCount} onClick={() => setPage(value => Math.min(pageCount, value + 1))}>Next fills</button>
        </div>
      )}
    </section>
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
  const [listLoading, setListLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(Boolean(runId))
  const [error, setError] = useState(null)
  const [reproducing, setReproducing] = useState(false)

  const refreshRuns = useCallback(async () => {
    setListLoading(true)
    try {
      setRuns(await listBacktests(50))
      setError(null)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setListLoading(false)
    }
  }, [])

  useEffect(() => { refreshRuns() }, [refreshRuns])
  useEffect(() => {
    let active = true
    if (!runId) {
      setRun(null)
      setDetailLoading(false)
      return () => { active = false }
    }
    setRun(null)
    setDetailLoading(true)
    setError(null)
    getBacktest(runId)
      .then(result => {
        if (!active) return
        setRun(result)
        setError(null)
      })
      .catch(requestError => {
        if (active) setError(requestError.message)
      })
      .finally(() => {
        if (active) setDetailLoading(false)
      })
    return () => { active = false }
  }, [runId])

  if (!runId) return <RunHistory runs={runs} navigate={navigate} loading={listLoading} />
  if (detailLoading) return <div className="card workbench-loading">Loading result…</div>
  if (error) return <div className="error-message">{error}</div>
  if (!run) return null

  const report = run.report
  const metrics = run.metrics || report?.metrics
  const fills = report?.fills || report?.trades || []
  const equity = report?.histories?.equity || []
  const warnings = report?.warnings || []
  const providerKind = marketDataSourceKind(report?.marketData)
  const datasetEvidence = report?.marketData?.dataset
  const tiingoCacheEvidence = datasetEvidence?.providerId === 'tiingo-eod' ? datasetEvidence.providerMetadata?.cache : null
  const metricItems = [
    ['Strategy return', percent(metrics?.totalReturn)],
    ['Buy & hold', percent(metrics?.buyAndHoldReturn)],
    ['Excess return', percent(metrics?.excessReturn)],
    ['Annualized return', percent(metrics?.annualizedReturn)],
    ['Max drawdown', percent(metrics?.maximumDrawdown)],
    ['Sharpe ratio', number(metrics?.sharpeRatio)],
    ['Sortino ratio', number(metrics?.sortinoRatio)],
    ['Market exposure', percent(metrics?.exposurePercentage)],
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
        <SourceBadge kind={providerKind} />
        {providerKind === 'demo' && <strong>SYNTHETIC DEMO DATA — NOT REAL MARKET HISTORY</strong>}
        <span>Dataset {run.data.datasetId || report?.marketData?.dataset?.id || 'legacy-cache'}</span>
        <span>Immutable snapshot</span><code>{run.data.snapshot?.id || report?.marketData?.snapshotId}</code>
        <span>Content hash</span><code>{run.data.snapshot?.hash || report?.marketData?.hash}</code>
        {datasetEvidence?.providerId === 'tiingo-eod' && <><span>Tiingo · {datasetEvidence.adjustmentStatus} · retrieved {datasetEvidence.retrievedAt}</span><span>{report.marketData.firstTimestamp?.slice(0, 10)} → {report.marketData.lastTimestamp?.slice(0, 10)}</span><span>Acquisition cache: {tiingoCacheEvidence?.status || 'recorded'} · {tiingoCacheEvidence?.upstreamRequestCount ?? 0} upstream call(s) for the immutable revision</span></>}
      </section>
      <p className="research-performance-disclaimer">Historical backtest profitability is not evidence of future profit.</p>

      {error && <div className="error-message">{error}</div>}
      {run.state === 'failed' && <div className="error-message">{run.failure?.code}: {run.failure?.message}</div>}
      {report && (
        <>
          {warnings.length > 0 && (
            <section className="backtest-warning-panel" aria-labelledby="backtest-warnings-title">
              <div className="fill-ledger-heading">
                <div><p className="card-title">Evidence checks</p><h3 id="backtest-warnings-title">Research warnings</h3></div>
                <span className="count-badge">{warnings.length}</span>
              </div>
              {warnings.map(warning => (
                <article key={`${warning.code}-${JSON.stringify(warning.evidence)}`}>
                  <strong>{warning.code.replaceAll('_', ' ')}</strong>
                  <p>{warning.message}</p>
                  {warning.evidence && <code>{JSON.stringify(warning.evidence)}</code>}
                </article>
              ))}
            </section>
          )}

          <div className="result-metrics" aria-label="Backtest result metrics">
            {metricItems.map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
          </div>

          <div className="result-context">
            <div><span>Parameters</span><code>{JSON.stringify(run.strategy.parameters)}</code></div>
            <div><span>Requested range</span><strong>{run.dateRange.start} → {run.dateRange.end}</strong></div>
            <div><span>Engine</span><strong>{run.engine.id} v{run.engine.version}</strong></div>
            <button type="button" onClick={reproduce} disabled={reproducing || !run.sourceSnapshot}>
              {!run.sourceSnapshot ? 'Legacy run not reproducible' : (reproducing ? 'Reproducing…' : 'Reproduce from snapshot')}
            </button>
          </div>

          <div className="result-charts">
            <Sparkline values={equity.map(point => point.equity)} color="#56d364" label="Equity curve" />
            <Sparkline values={equity.map(point => point.drawdown)} color="#ff7b72" label="Drawdown" invert />
          </div>

          <FillLedger fills={fills} />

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
