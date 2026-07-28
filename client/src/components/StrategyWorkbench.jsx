import StrategyEditor from './StrategyEditor'
import BacktestRuns from './BacktestRuns'
import ExperimentLab from './ExperimentLab'
import DatasetWorkbench from './DatasetWorkbench'
import PortfolioStrategyLab from './PortfolioStrategyLab'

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
            className={route.page === 'datasets' ? 'active' : ''}
            aria-current={route.page === 'datasets' ? 'page' : undefined}
            onClick={() => navigate({ page: 'datasets' })}
          >
            Datasets
          </button>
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
          <button
            type="button"
            className={route.page === 'experiments' ? 'active' : ''}
            aria-current={route.page === 'experiments' ? 'page' : undefined}
            onClick={() => navigate({ page: 'experiments' })}
          >
            Experiments
          </button>
          <button
            type="button"
            className={route.page === 'portfolio-strategies' ? 'active' : ''}
            aria-current={route.page === 'portfolio-strategies' ? 'page' : undefined}
            onClick={() => navigate({ page: 'portfolio-strategies' })}
          >
            Portfolio rotation
          </button>
        </nav>
      </div>

      {route.page === 'datasets' ? (
        <DatasetWorkbench datasetId={route.datasetId} navigate={navigate} />
      ) : route.page === 'strategies' ? (
        <StrategyEditor navigate={navigate} />
      ) : route.page === 'runs' ? (
        <BacktestRuns runId={route.runId} navigate={navigate} />
      ) : route.page === 'experiments' ? (
        <ExperimentLab experimentId={route.experimentId} navigate={navigate} />
      ) : (
        <PortfolioStrategyLab runId={route.portfolioRunId} navigate={navigate} />
      )}
    </main>
  )
}

export default StrategyWorkbench
