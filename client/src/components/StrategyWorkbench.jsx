import StrategyEditor from './StrategyEditor'
import BacktestRuns from './BacktestRuns'

function StrategyWorkbench({ route, navigate }) {
  return (
    <main className="workbench-main">
      <div className="workbench-topbar">
        <div>
          <p className="card-title">Programmable Strategy Workbench</p>
          <h1>Research strategies safely</h1>
        </div>
        <nav className="workbench-tabs" aria-label="Strategy workbench">
          <button
            type="button"
            className={route.page === 'strategies' ? 'active' : ''}
            aria-current={route.page === 'strategies' ? 'page' : undefined}
            onClick={() => navigate({ page: 'strategies' })}
          >
            Strategies
          </button>
          <button
            type="button"
            className={route.page === 'runs' ? 'active' : ''}
            aria-current={route.page === 'runs' ? 'page' : undefined}
            onClick={() => navigate({ page: 'runs' })}
          >
            Backtest runs
          </button>
        </nav>
      </div>

      {route.page === 'strategies' ? (
        <StrategyEditor navigate={navigate} />
      ) : (
        <BacktestRuns runId={route.runId} navigate={navigate} />
      )}
    </main>
  )
}

export default StrategyWorkbench
