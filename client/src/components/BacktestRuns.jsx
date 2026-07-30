import { useCallback, useEffect, useMemo, useState } from 'react'
import { getBacktest, listBacktests, reproduceBacktest } from '../services/api'
import { reproductionRelationship, shortRunId } from '../utils/runIdentity'
import { marketDataSourceKind } from '../utils/sourceProvenance'
import BacktestPerformanceChart from './BacktestPerformanceChart'
import { SourceBadge } from './DatasetWorkbench'

const FILL_PAGE_SIZE = 50

function percent(value) {
  return value == null || !Number.isFinite(Number(value))
    ? 'Not available'
    : `${(Number(value) * 100).toFixed(2)}%`
}

function number(value, digits = 2) {
  return value == null || !Number.isFinite(Number(value))
    ? 'Not available'
    : Number(value).toFixed(digits)
}

function money(value) {
  return value == null || !Number.isFinite(Number(value))
    ? 'Not available'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value)
}

function timestamp(value) {
  if (!value) return 'Unknown time'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function resultVerdict(metrics) {
  const excess = Number(metrics?.excessReturn)
  if (!Number.isFinite(excess)) {
    return {
      tone: 'neutral',
      title: 'Benchmark comparison is unavailable.',
      detail: 'This run does not contain enough benchmark evidence for a reliable comparison.'
    }
  }
  const difference = Math.abs(excess * 100).toFixed(2)
  if (excess > 0.0000001) {
    return {
      tone: 'positive',
      title: `Beat buy-and-hold by ${difference} percentage points.`,
      detail: 'The strategy finished ahead of holding the asset over the same historical period.'
    }
  }
  if (excess < -0.0000001) {
    return {
      tone: 'negative',
      title: `Underperformed buy-and-hold by ${difference} percentage points.`,
      detail: 'Simply holding the asset would have produced the stronger historical result.'
    }
  }
  return {
    tone: 'neutral',
    title: 'Finished level with buy-and-hold.',
    detail: 'The strategy and benchmark produced nearly the same historical return.'
  }
}

function warningTitle(warning) {
  const titles = {
    INSUFFICIENT_RETURN_OBSERVATIONS: 'Risk ratios have limited evidence',
    ZERO_RETURN_VARIANCE: 'Sharpe ratio cannot be interpreted',
    NO_DOWNSIDE_DEVIATION: 'Sortino ratio cannot be interpreted',
    TOO_FEW_COMPLETED_ROUND_TRIPS: 'Trade statistics are fragile',
    UNDERPERFORMS_BUY_AND_HOLD: 'The simpler benchmark won'
  }
  return titles[warning.code] || warning.code.replaceAll('_', ' ').toLowerCase()
}

function MetricCard({ label, value, emphasis = false }) {
  return (
    <div className={emphasis ? 'metric-card metric-card-emphasis' : 'metric-card'}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function MetricGroup({ title, items }) {
  return (
    <section className="metric-group">
      <h3>{title}</h3>
      <dl>
        {items.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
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
        <div>
          <p className="card-title">Trading activity</p>
          <h3 id="fill-ledger-title">Fill ledger</h3>
        </div>
        <span>{fills.length} fills{fills.length > FILL_PAGE_SIZE ? ` · page ${visiblePage} of ${pageCount}` : ''}</span>
      </div>
      <div className="strategy-table-wrap">
        <table>
          <thead>
            <tr><th>ID</th><th>Side</th><th>Signal</th><th>Executed</th><th>Qty</th><th>Price</th><th>Fees</th><th>Realized P&amp;L</th></tr>
          </thead>
          <tbody>
            {visibleFills.length ? visibleFills.map(fill => (
              <tr key={fill.id}>
                <td>{fill.id}</td>
                <td className={`trade-side-${fill.side}`}>{fill.side}</td>
                <td>{fill.signalTimestamp}</td>
                <td>{fill.executedAt}</td>
                <td>{fill.quantity}</td>
                <td>{money(fill.price)}</td>
                <td>{money(fill.fees?.total)}</td>
                <td>{fill.realizedPnl == null ? '—' : money(fill.realizedPnl)}</td>
              </tr>
            )) : <tr><td colSpan="8">No fills were generated in this run.</td></tr>}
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

function RunHistory({ runs, navigate, loading, error }) {
  const [search, setSearch] = useState('')
  const [state, setState] = useState('all')
  const [sort, setSort] = useState('newest')
  const visibleRuns = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const matches = runs.filter(run => {
      const searchable = [
        run.strategy?.name,
        run.strategy?.id,
        run.symbol,
        run.id,
        run.data?.datasetId
      ].filter(Boolean).join(' ').toLowerCase()
      return (state === 'all' || run.state === state) && (!needle || searchable.includes(needle))
    })
    return [...matches].sort((left, right) => {
      if (sort === 'return') return Number(right.metrics?.totalReturn ?? -Infinity) - Number(left.metrics?.totalReturn ?? -Infinity)
      if (sort === 'excess') return Number(right.metrics?.excessReturn ?? -Infinity) - Number(left.metrics?.excessReturn ?? -Infinity)
      if (sort === 'drawdown') return Number(left.metrics?.maximumDrawdown ?? Infinity) - Number(right.metrics?.maximumDrawdown ?? Infinity)
      return new Date(right.timestamps?.createdAt || 0) - new Date(left.timestamps?.createdAt || 0)
    })
  }, [runs, search, sort, state])

  return (
    <section className="run-history card" aria-labelledby="run-history-title">
      <div className="run-history-heading">
        <div>
          <p className="workflow-eyebrow">Results</p>
          <h2 id="run-history-title">50 most recent backtests</h2>
          <p className="workbench-help">Search, filter, and sort the latest 50 runs. Exact source and dataset evidence remain attached to every run.</p>
        </div>
        <span className="count-badge">{visibleRuns.length} of {runs.length}</span>
      </div>
      <div className="run-history-controls">
        <label>
          <span>Search</span>
          <input value={search} onChange={event => setSearch(event.target.value)} placeholder="Strategy, symbol, dataset, or run" />
        </label>
        <label>
          <span>Status</span>
          <select value={state} onChange={event => setState(event.target.value)}>
            <option value="all">All runs</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="running">Running</option>
            <option value="queued">Queued</option>
          </select>
        </label>
        <label>
          <span>Sort</span>
          <select value={sort} onChange={event => setSort(event.target.value)}>
            <option value="newest">Newest first</option>
            <option value="return">Highest return</option>
            <option value="excess">Best vs benchmark</option>
            <option value="drawdown">Lowest drawdown</option>
          </select>
        </label>
      </div>
      {error && <div className="error-message" role="alert">{error}</div>}
      {loading && <p className="workbench-help" role="status">Loading runs…</p>}
      {!loading && !error && runs.length === 0 && (
        <div className="empty-card-state"><p>No backtests yet</p><span>Configure a strategy, choose data, and run your first test.</span></div>
      )}
      {!loading && !error && runs.length > 0 && visibleRuns.length === 0 && (
        <div className="empty-card-state"><p>No runs match these filters</p><span>Try a broader search or another status.</span></div>
      )}
      <div className="run-history-list">
        {visibleRuns.map(run => {
          const metrics = run.metrics
          return (
            <article className="run-history-row" key={run.id}>
              <button
                type="button"
                className="run-history-open"
                onClick={() => navigate({ page: 'runs', runId: run.id, fromRun: run.id })}
              >
                <span className={`run-state run-state-${run.state}`}>{run.state}</span>
                <span className="run-history-primary">
                  <strong>{run.strategy.name || run.strategy.id}</strong>
                  <span>{run.symbol} · {run.dateRange.start} to {run.dateRange.end}</span>
                </span>
                <span className="run-history-stats">
                  <span><small>Return</small><strong>{percent(metrics?.totalReturn)}</strong></span>
                  <span><small>Vs benchmark</small><strong>{percent(metrics?.excessReturn)}</strong></span>
                  <span><small>Fills</small><strong>{metrics?.fillCount ?? metrics?.tradeCount ?? '—'}</strong></span>
                </span>
                <span className="run-history-date">{timestamp(run.timestamps?.createdAt)}</span>
              </button>
              <details className="run-history-technical">
                <summary>Run evidence</summary>
                <dl>
                  <div><dt>Run</dt><dd>{shortRunId(run.id)}</dd></div>
                  <div><dt>Strategy version</dt><dd>v{run.strategy.version}</dd></div>
                  <div><dt>Source hash</dt><dd><code>{run.strategy.contentHash || 'Legacy run'}</code></dd></div>
                  <div><dt>Dataset</dt><dd>{run.data.datasetId || 'Legacy cache'}</dd></div>
                  <div><dt>Snapshot</dt><dd><code>{run.data.snapshot?.id || 'Unavailable'}</code></dd></div>
                </dl>
                {reproductionRelationship(run) && <p>{reproductionRelationship(run)}</p>}
              </details>
            </article>
          )
        })}
      </div>
    </section>
  )
}

function BacktestRuns({ runId, navigate }) {
  const [runs, setRuns] = useState([])
  const [run, setRun] = useState(null)
  const [listLoading, setListLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(Boolean(runId))
  const [listError, setListError] = useState(null)
  const [detailError, setDetailError] = useState(null)
  const [reproducing, setReproducing] = useState(false)

  const refreshRuns = useCallback(async () => {
    setListLoading(true)
    try {
      setRuns(await listBacktests(50))
      setListError(null)
    } catch (requestError) {
      setListError(requestError.message)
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
    setDetailError(null)
    getBacktest(runId)
      .then(result => {
        if (!active) return
        setRun(result)
        setDetailError(null)
      })
      .catch(requestError => {
        if (active) setDetailError(requestError.message)
      })
      .finally(() => {
        if (active) setDetailLoading(false)
      })
    return () => { active = false }
  }, [runId])

  if (!runId) return <RunHistory runs={runs} navigate={navigate} loading={listLoading} error={listError} />
  if (detailLoading) return <div className="card workbench-loading" role="status">Loading result…</div>
  if (detailError && !run) return <div className="error-message">{detailError}</div>
  if (!run) return null

  const report = run.report
  const metrics = run.metrics || report?.metrics
  const fills = report?.fills || report?.trades || []
  const equity = report?.histories?.equity || []
  const warnings = report?.warnings || []
  const verdict = resultVerdict(metrics)
  const providerKind = marketDataSourceKind(report?.marketData)
  const datasetEvidence = report?.marketData?.dataset
  const tiingoCacheEvidence = datasetEvidence?.providerId === 'tiingo-eod' ? datasetEvidence.providerMetadata?.cache : null
  const context = {
    strategyId: run.strategy.id,
    version: run.strategy.version,
    datasetId: run.data.datasetId,
    snapshotId: run.data.snapshot?.id,
    fromRun: run.id
  }
  const performanceItems = [
    ['Annualized return', percent(metrics?.annualizedReturn)],
    ['Ending equity', money(metrics?.endingEquity)],
    ['Starting cash', money(run.startingCash)]
  ]
  const riskItems = [
    ['Annualized volatility', percent(metrics?.annualizedVolatility)],
    ['Sortino ratio', number(metrics?.sortinoRatio)],
    ['Calmar ratio', number(metrics?.calmarRatio)],
    ['Longest drawdown', metrics?.maximumDrawdownDurationBars == null ? 'Not available' : `${metrics.maximumDrawdownDurationBars} bars`]
  ]
  const activityItems = [
    ['Completed round trips', String(metrics?.completedRoundTrips ?? 0)],
    ['Win rate', percent(metrics?.winRate)],
    ['Market exposure', percent(metrics?.exposurePercentage)],
    ['Turnover', number(metrics?.turnover)],
    ['Total fees', money(metrics?.totalFees)],
    ['Modeled slippage', money(metrics?.modeledSlippage)],
    ['Average holding time', metrics?.averageHoldingPeriodBars == null ? 'Not available' : `${number(metrics.averageHoldingPeriodBars, 1)} bars`]
  ]

  const reproduce = async () => {
    setReproducing(true)
    setDetailError(null)
    try {
      const next = await reproduceBacktest(run.id)
      await refreshRuns()
      navigate({ page: 'runs', runId: next.id, fromRun: run.id })
    } catch (requestError) {
      setDetailError(requestError.message)
    } finally {
      setReproducing(false)
    }
  }

  return (
    <article className="run-result card" aria-labelledby="run-result-title">
      <button type="button" className="back-link" onClick={() => navigate({ page: 'runs' })}>← Backtest history</button>

      <header className={`result-hero result-hero-${verdict.tone}`}>
        <div>
          <p className="workflow-eyebrow">Result · {run.strategy.name} · {run.symbol}</p>
          <h2 id="run-result-title">{verdict.title}</h2>
          <p>{verdict.detail}</p>
          <span className="result-source-summary">
            <SourceBadge kind={providerKind} />
            {run.dateRange.start} to {run.dateRange.end} · strategy v{run.strategy.version}
          </span>
          {providerKind === 'demo' && <strong className="result-demo-warning">Synthetic demo data — not real market history</strong>}
        </div>
        <span className={`run-state run-state-${run.state}`}>{run.state}</span>
      </header>

      {detailError && <div className="error-message">{detailError}</div>}
      {run.state === 'failed' && <div className="error-message">{run.failure?.message || 'This run failed.'}</div>}

      {report && (
        <>
          <section className="result-core-metrics" aria-label="Core backtest metrics">
            <MetricCard label="Strategy return" value={percent(metrics?.totalReturn)} emphasis />
            <MetricCard label="Buy-and-hold" value={percent(metrics?.buyAndHoldReturn)} emphasis />
            <MetricCard label="Excess return" value={percent(metrics?.excessReturn)} emphasis />
            <MetricCard label="Maximum drawdown" value={percent(metrics?.maximumDrawdown)} />
            <MetricCard label="Sharpe ratio" value={number(metrics?.sharpeRatio)} />
            <MetricCard label="Ending equity" value={money(metrics?.endingEquity)} />
          </section>

          <nav className="result-actions" aria-label="Result actions">
            <button type="button" className="primary-action" onClick={() => navigate({ page: 'strategies', ...context, workflowStep: 'strategy' })}>Edit and rerun</button>
            <button type="button" onClick={() => navigate({ page: 'experiments', ...context, workflowStep: 'robustness' })}>Test robustness</button>
            <button type="button" onClick={() => navigate({ page: 'strategies', strategyId: run.strategy.id, version: run.strategy.version, fromRun: run.id })}>Open strategy</button>
          </nav>

          <BacktestPerformanceChart history={equity} benchmarkReturn={metrics?.buyAndHoldReturn} />

          <section className={warnings.length ? 'result-cautions has-warnings' : 'result-cautions'} aria-labelledby="result-cautions-title">
            <div>
              <p className="card-title">What should I distrust?</p>
              <h3 id="result-cautions-title">{warnings.length ? `${warnings.length} research caution${warnings.length === 1 ? '' : 's'}` : 'No automated warnings'}</h3>
              <p>{warnings.length ? 'These checks do not invalidate the run, but they reduce how much confidence to place in it.' : 'Automated checks found no obvious evidence gaps. Historical performance can still fail out of sample.'}</p>
            </div>
            {warnings.length > 0 && (
              <div className="result-warning-list">
                {warnings.map(warning => (
                  <article key={`${warning.code}-${JSON.stringify(warning.evidence)}`}>
                    <strong>{warningTitle(warning)}</strong>
                    <p>{warning.message}</p>
                    {warning.evidence && <details><summary>Warning evidence</summary><pre>{JSON.stringify(warning.evidence, null, 2)}</pre></details>}
                  </article>
                ))}
              </div>
            )}
          </section>

          <div className="metric-groups">
            <MetricGroup title="Performance" items={performanceItems} />
            <MetricGroup title="Risk" items={riskItems} />
            <MetricGroup title="Trading activity" items={activityItems} />
          </div>

          <FillLedger fills={fills} />

          <details className="technical-evidence">
            <summary>
              <span>Technical evidence</span>
              <small>Dataset proof, hashes, assumptions, engine, source, and raw reports</small>
            </summary>
            <div className="technical-evidence-content">
              <section className={`run-dataset-proof ${providerKind === 'demo' ? 'dataset-identity-demo' : ''}`}>
                <SourceBadge kind={providerKind} />
                {providerKind === 'demo' && <strong>Synthetic demo data — not real market history</strong>}
                <span>Dataset</span><code>{run.data.datasetId || datasetEvidence?.id || 'Legacy cache'}</code>
                <span>Immutable snapshot</span><code>{run.data.snapshot?.id || report.marketData?.snapshotId || 'Unavailable'}</code>
                <span>Content hash</span><code>{run.data.snapshot?.hash || report.marketData?.hash || 'Unavailable'}</code>
                {datasetEvidence?.providerId === 'tiingo-eod' && (
                  <>
                    <span>Tiingo · {datasetEvidence.adjustmentStatus} · retrieved {datasetEvidence.retrievedAt}</span>
                    <span>{report.marketData.firstTimestamp?.slice(0, 10)} → {report.marketData.lastTimestamp?.slice(0, 10)}</span>
                    <span>Acquisition cache: {tiingoCacheEvidence?.status || 'recorded'} · {tiingoCacheEvidence?.upstreamRequestCount ?? 0} upstream call(s)</span>
                  </>
                )}
              </section>
              <dl className="result-technical-summary">
                <div><dt>Parameters</dt><dd><code>{JSON.stringify(run.strategy.parameters)}</code></dd></div>
                <div><dt>Requested range</dt><dd>{run.dateRange.start} → {run.dateRange.end}</dd></div>
                <div><dt>Engine</dt><dd>{run.engine.id} v{run.engine.version}</dd></div>
                <div><dt>Source hash</dt><dd><code>{run.strategy.contentHash || 'Legacy run'}</code></dd></div>
              </dl>
              <button type="button" onClick={reproduce} disabled={reproducing || !run.sourceSnapshot}>
                {!run.sourceSnapshot ? 'Legacy run cannot be reproduced exactly' : (reproducing ? 'Reproducing…' : 'Reproduce exact run')}
              </button>
              <div className="result-details-grid">
                <details><summary>Assumptions</summary><ul>{(report.assumptions || []).map(item => <li key={item}>{item}</li>)}</ul></details>
                <details><summary>Data provenance</summary><pre>{JSON.stringify(report.marketData?.provenance, null, 2)}</pre></details>
                {report.sourceSnapshot ? (
                  <details><summary>Exact source snapshot</summary><p>{report.sourceSnapshot.language} v{report.sourceSnapshot.languageVersion} · {report.sourceSnapshot.contentHash}</p><pre>{report.sourceSnapshot.source}</pre></details>
                ) : (
                  <details><summary>Exact source snapshot</summary><p>This legacy run predates source snapshots.</p></details>
                )}
                <details><summary>JSON report</summary><pre>{JSON.stringify(report, null, 2)}</pre></details>
                <details><summary>Markdown report</summary><pre>{report.markdown}</pre></details>
              </div>
            </div>
          </details>
          <p className="research-performance-disclaimer">Historical backtest profitability is not evidence of future profit.</p>
        </>
      )}
    </article>
  )
}

export default BacktestRuns
