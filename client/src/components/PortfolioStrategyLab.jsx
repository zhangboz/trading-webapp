import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  getPortfolioBacktest,
  listPortfolioBacktests,
  reproducePortfolioBacktest,
  runPortfolioBacktest
} from '../services/api'

const initialWeightsExample = {
  AAPL: 0.25,
  NVDA: 0.25,
  TSLA: 0.25,
  MSFT: 0.25
}

const decisionsExample = [
  {
    signalDate: '2025-06-20',
    reason: 'Model expects software stocks to weaken; rotate MSFT into MU.',
    targetWeights: {
      AAPL: 0.25,
      NVDA: 0.25,
      TSLA: 0.25,
      MU: 0.25
    },
    metadata: {
      model: 'example-model',
      thesis: 'software-risk'
    }
  },
  {
    signalDate: '2025-06-30',
    reason: 'Model flags hardware as overheated; exit NVDA and MU and keep dry powder.',
    targetWeights: {
      AAPL: 0.25,
      TSLA: 0.25,
      CASH: 0.5
    },
    metadata: {
      model: 'example-model',
      thesis: 'hardware-overheated'
    }
  }
]

const pretty = value => JSON.stringify(value, null, 2)

function percent(value) {
  return value == null ? 'n/a' : `${(Number(value) * 100).toFixed(2)}%`
}

function money(value) {
  return value == null
    ? 'n/a'
    : new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(Number(value))
}

function dateTime(value) {
  if (!value) return 'n/a'
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeZone: 'UTC'
  }).format(new Date(value))
}

function weightSummary(weights) {
  return Object.entries(weights || {})
    .filter(([, weight]) => Number(weight) > 0.000001)
    .map(([symbol, weight]) => `${symbol} ${(Number(weight) * 100).toFixed(1)}%`)
    .join(' / ')
}

function PortfolioRunReport({ run, onReproduce, busy }) {
  if (!run) return null
  if (run.state === 'failed') {
    return <section className="card portfolio-run-report">
      <p className="card-title">Run failed</p>
      <h2>{run.name}</h2>
      <div className="error-message"><code>{run.failure?.code}</code>: {run.failure?.message}</div>
    </section>
  }
  const report = run.report
  if (!report) {
    return <section className="card portfolio-run-report"><p>Run state: {run.state}</p></section>
  }
  return <section className="card portfolio-run-report">
    <div className="section-heading-inline">
      <div>
        <p className="card-title">Exactly reproducible portfolio report</p>
        <h2>{run.name}</h2>
        <p>{run.universe.join(', ')} / {report.marketData.alignment.commonBarCount} common completed bars</p>
      </div>
      <button type="button" onClick={onReproduce} disabled={busy}>
        {busy ? 'Reproducing...' : 'Reproduce exact run'}
      </button>
    </div>

    <div className="portfolio-metric-grid">
      <div><span>Total return</span><strong>{percent(report.metrics.totalReturn)}</strong></div>
      <div><span>Equal-weight benchmark</span><strong>{percent(report.metrics.buyAndHoldReturn)}</strong></div>
      <div><span>Excess return</span><strong>{percent(report.metrics.excessReturn)}</strong></div>
      <div><span>Maximum drawdown</span><strong>{percent(report.metrics.maximumDrawdown)}</strong></div>
      <div><span>Ending equity</span><strong>{money(report.metrics.endingEquity)}</strong></div>
      <div><span>Cash at end</span><strong>{percent(report.ending.weights.CASH)}</strong></div>
      <div><span>Turnover</span><strong>{report.metrics.turnover?.toFixed(2) ?? 'n/a'}x</strong></div>
      <div><span>Fees / slippage</span><strong>{money(report.metrics.totalFees)} / {money(report.metrics.modeledSlippage)}</strong></div>
    </div>

    <div className="portfolio-run-identities">
      <span>Run <code>{run.id}</code></span>
      <span>Strategy <code>{run.strategy.hash.slice(0, 16)}...</code></span>
      <span>Data manifest <code>{run.marketData.manifestHash.slice(0, 16)}...</code></span>
    </div>

    {report.warnings.length > 0 && <details className="portfolio-warning-list">
      <summary>Research warnings ({report.warnings.length})</summary>
      <ul>{report.warnings.map((warning, index) => <li key={`${warning.code}-${index}`}>
        <code>{warning.code}</code> {warning.message}
      </li>)}</ul>
    </details>}

    <section className="portfolio-report-section">
      <h3>Allocation timeline</h3>
      <div className="table-scroll">
        <table>
          <thead><tr><th>Signal / execution</th><th>Reason</th><th>Target</th><th>Actual after fill</th><th>Turnover</th></tr></thead>
          <tbody>{report.rebalances.map(rebalance => <tr key={rebalance.id}>
            <td>{rebalance.signalTimestamp ? dateTime(rebalance.signalTimestamp) : 'Initial setup'}<br /><small>Filled {dateTime(rebalance.executedAt)}</small></td>
            <td>{rebalance.reason}</td>
            <td>{weightSummary(rebalance.targetWeights)}</td>
            <td>{weightSummary(rebalance.weightsAfter)}</td>
            <td>{percent(rebalance.projectedTurnover)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>

    <section className="portfolio-report-section">
      <h3>Fill ledger</h3>
      <div className="table-scroll">
        <table>
          <thead><tr><th>Execution</th><th>Ticker</th><th>Side</th><th>Quantity</th><th>Price</th><th>Fees</th><th>Realized P/L</th></tr></thead>
          <tbody>{report.fills.map(fill => <tr key={fill.id}>
            <td>{dateTime(fill.executedAt)}</td>
            <td><strong>{fill.symbol}</strong></td>
            <td><span className={`portfolio-side portfolio-side-${fill.side}`}>{fill.side}</span></td>
            <td>{fill.quantity}</td>
            <td>{money(fill.price)}</td>
            <td>{money(fill.fees.total)}</td>
            <td>{fill.realizedPnl == null ? '-' : money(fill.realizedPnl)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>

    <details className="portfolio-technical-details">
      <summary>Assumptions and immutable data identities</summary>
      <ul>{report.assumptions.map(item => <li key={item}>{item}</li>)}</ul>
      <pre>{pretty(report.marketData.assets)}</pre>
    </details>
  </section>
}

function PortfolioStrategyLab({ runId, navigate }) {
  const [form, setForm] = useState({
    name: 'Software-to-hardware rotation, then cash',
    symbols: 'AAPL,NVDA,TSLA,MSFT,MU',
    startDate: '2025-06-02',
    endDate: '2025-07-10',
    startingCash: '10000',
    executionProfile: 'baseline',
    maxPositions: '5',
    maxPositionWeight: '50',
    minCashWeight: '0',
    maxTurnover: '',
    initialWeights: pretty(initialWeightsExample),
    decisions: pretty(decisionsExample)
  })
  const [run, setRun] = useState(null)
  const [recentRuns, setRecentRuns] = useState([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)

  const refreshRuns = useCallback(async () => {
    const runs = await listPortfolioBacktests(20)
    setRecentRuns(runs)
  }, [])

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const [runs, selected] = await Promise.all([
          listPortfolioBacktests(20),
          runId ? getPortfolioBacktest(runId) : Promise.resolve(null)
        ])
        if (!active) return
        setRecentRuns(runs)
        setRun(selected)
        setError(null)
      } catch (requestError) {
        if (active) setError(requestError.message)
      }
    }
    load()
    return () => { active = false }
  }, [runId])

  const symbols = useMemo(() => form.symbols.split(',').map(item => item.trim().toUpperCase()).filter(Boolean), [form.symbols])

  const update = (field, value) => {
    setForm(previous => ({ ...previous, [field]: value }))
    setError(null)
  }

  const buildRequest = () => {
    const initialWeights = JSON.parse(form.initialWeights)
    const decisions = JSON.parse(form.decisions)
    return {
      name: form.name,
      symbols,
      startDate: form.startDate,
      endDate: form.endDate,
      timeframe: '1d',
      startingCash: Number(form.startingCash),
      executionProfile: form.executionProfile,
      strategy: {
        type: 'scheduled-target-weights',
        initialWeights,
        decisions
      },
      constraints: {
        maxPositions: Number(form.maxPositions),
        maxPositionWeight: Number(form.maxPositionWeight) / 100,
        minCashWeight: Number(form.minCashWeight) / 100,
        ...(form.maxTurnover ? { maxTurnoverPerRebalance: Number(form.maxTurnover) / 100 } : {})
      }
    }
  }

  const submit = async event => {
    event.preventDefault()
    setBusy('run')
    setError(null)
    try {
      const result = await runPortfolioBacktest(buildRequest())
      setRun(result)
      await refreshRuns()
      navigate({ page: 'portfolio-strategies', portfolioRunId: result.id })
    } catch (requestError) {
      setError(requestError instanceof SyntaxError
        ? `Allocation JSON is invalid: ${requestError.message}`
        : requestError.message)
    } finally {
      setBusy('')
    }
  }

  const reproduce = async () => {
    if (!run) return
    setBusy('reproduce')
    setError(null)
    try {
      const result = await reproducePortfolioBacktest(run.id)
      setRun(result)
      await refreshRuns()
      navigate({ page: 'portfolio-strategies', portfolioRunId: result.id })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  return <div className="portfolio-lab-layout">
    <section className="card portfolio-strategy-form">
      <div>
        <p className="card-title">Multi-asset target allocation adapter</p>
        <h2>Test model-driven portfolio rotation</h2>
        <p>
          Your model emits dated target weights. This engine converts them into deterministic next-open
          sell/buy orders, including an explicit CASH target. Historical profit is a measured outcome, never a guarantee.
        </p>
      </div>
      {error && <div className="error-message">{error}</div>}
      <form onSubmit={submit}>
        <div className="portfolio-form-grid">
          <label><span>Run name</span><input value={form.name} onChange={event => update('name', event.target.value)} /></label>
          <label><span>Universe (comma-separated)</span><input value={form.symbols} onChange={event => update('symbols', event.target.value.toUpperCase())} /></label>
          <label><span>Start date</span><input type="date" value={form.startDate} onChange={event => update('startDate', event.target.value)} /></label>
          <label><span>End date</span><input type="date" value={form.endDate} onChange={event => update('endDate', event.target.value)} /></label>
          <label><span>Starting cash</span><input type="number" min="100" step="100" value={form.startingCash} onChange={event => update('startingCash', event.target.value)} /></label>
          <label><span>Execution costs</span><select value={form.executionProfile} onChange={event => update('executionProfile', event.target.value)}>
            <option value="baseline">Baseline</option>
            <option value="conservative">Conservative stress</option>
          </select></label>
        </div>

        <fieldset>
          <legend>Portfolio constraints</legend>
          <div className="portfolio-form-grid constraints">
            <label><span>Maximum positions</span><input type="number" min="1" max="100" value={form.maxPositions} onChange={event => update('maxPositions', event.target.value)} /></label>
            <label><span>Maximum ticker weight (%)</span><input type="number" min="0.01" max="100" step="0.01" value={form.maxPositionWeight} onChange={event => update('maxPositionWeight', event.target.value)} /></label>
            <label><span>Minimum cash (%)</span><input type="number" min="0" max="99.99" step="0.01" value={form.minCashWeight} onChange={event => update('minCashWeight', event.target.value)} /></label>
            <label><span>Maximum turnover per rebalance (%)</span><input type="number" min="0.01" max="200" step="0.01" placeholder="Optional" value={form.maxTurnover} onChange={event => update('maxTurnover', event.target.value)} /></label>
          </div>
        </fieldset>

        <label className="portfolio-json-field">
          <span>Initial test allocation (first common open)</span>
          <textarea rows="8" spellCheck="false" value={form.initialWeights} onChange={event => update('initialWeights', event.target.value)} />
        </label>
        <label className="portfolio-json-field">
          <span>Completed-bar model decisions</span>
          <textarea rows="24" spellCheck="false" value={form.decisions} onChange={event => update('decisions', event.target.value)} />
        </label>
        <p className="workbench-help">
          Weights are decimals from 0 to 1 and must total 1 after CASH. Missing symbols target zero.
          A decision dated June 20 fills at the next exact bar shared by every ticker.
        </p>
        <button className="primary" type="submit" disabled={Boolean(busy) || symbols.length === 0}>
          {busy === 'run' ? 'Running portfolio test...' : 'Run portfolio backtest'}
        </button>
      </form>
    </section>

    <aside className="card portfolio-run-list">
      <p className="card-title">Saved portfolio runs</p>
      <h2>Recent tests</h2>
      {recentRuns.length === 0 ? <p className="workbench-help">No portfolio runs yet.</p> : <ul>
        {recentRuns.map(item => <li key={item.id}>
          <button type="button" className={run?.id === item.id ? 'active' : ''} onClick={() => navigate({ page: 'portfolio-strategies', portfolioRunId: item.id })}>
            <strong>{item.name}</strong>
            <span>{item.state} / {item.metrics ? percent(item.metrics.totalReturn) : item.failure?.code}</span>
            <small>{item.universe.join(', ')}</small>
          </button>
        </li>)}
      </ul>}
    </aside>

    <PortfolioRunReport run={run} onReproduce={reproduce} busy={busy === 'reproduce'} />
  </div>
}

export default PortfolioStrategyLab
