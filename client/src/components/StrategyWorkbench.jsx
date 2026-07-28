import StrategyEditor from './StrategyEditor'
import BacktestRuns from './BacktestRuns'
import ExperimentLab from './ExperimentLab'
import DatasetWorkbench from './DatasetWorkbench'
import PortfolioStrategyLab from './PortfolioStrategyLab'

function researchContext(route) {
  return {
    strategyId: route.strategyId,
    version: route.version,
    datasetId: route.datasetId,
    snapshotId: route.snapshotId,
    fromRun: route.runId || route.fromRun
  }
}

function StrategyWorkbench({ route, navigate }) {
  const context = researchContext(route)
  const strategyStep = route.page === 'strategies' && route.workflowStep !== 'backtest'
  const backtestStep = route.page === 'strategies' && route.workflowStep === 'backtest'
  const portfolioPage = route.page === 'portfolio-strategies'

  return (
    <main className="workbench-main">
      <div className="workbench-topbar">
        <div>
          <p className="card-title">Programmable Strategy Workbench</p>
          <h1>Research strategies safely</h1>
        </div>
        <div className="workbench-navigation">
          <nav className="workbench-tabs workbench-flow" aria-label="Research workflow">
            <button
              type="button"
              className={route.page === 'datasets' ? 'active' : ''}
              aria-current={route.page === 'datasets' ? 'step' : undefined}
              onClick={() => navigate({ page: 'datasets', ...context })}
            >
              <span className="workbench-step-number" aria-hidden="true">1</span>
              Data
            </button>
            <button
              type="button"
              className={strategyStep ? 'active' : ''}
              aria-current={strategyStep ? 'step' : undefined}
              onClick={() => navigate({ page: 'strategies', ...context })}
            >
              <span className="workbench-step-number" aria-hidden="true">2</span>
              Strategy
            </button>
            <button
              type="button"
              className={backtestStep ? 'active' : ''}
              aria-current={backtestStep ? 'step' : undefined}
              onClick={() => navigate({ page: 'strategies', ...context, workflowStep: 'backtest' })}
            >
              <span className="workbench-step-number" aria-hidden="true">3</span>
              Backtest
            </button>
            <button
              type="button"
              className={route.page === 'runs' ? 'active' : ''}
              aria-current={route.page === 'runs' ? 'step' : undefined}
              onClick={() => navigate({ page: 'runs', ...context })}
            >
              <span className="workbench-step-number" aria-hidden="true">4</span>
              Results
            </button>
            <button
              type="button"
              className={route.page === 'experiments' ? 'active' : ''}
              aria-current={route.page === 'experiments' ? 'step' : undefined}
              onClick={() => navigate({ page: 'experiments', ...context })}
            >
              <span className="workbench-step-number" aria-hidden="true">5</span>
              Robustness
            </button>
          </nav>
          <details className="workbench-advanced-nav" open={portfolioPage}>
            <summary>Advanced</summary>
            <div className="workbench-tabs workbench-advanced-actions">
              <button
                type="button"
                className={portfolioPage ? 'active' : ''}
                aria-current={portfolioPage ? 'page' : undefined}
                onClick={() => navigate({ page: 'portfolio-strategies' })}
              >
                Portfolio rotation
              </button>
            </div>
          </details>
        </div>
      </div>

      {route.page === 'datasets' ? (
        <DatasetWorkbench datasetId={route.datasetId} route={route} navigate={navigate} />
      ) : route.page === 'strategies' ? (
        <StrategyEditor route={route} navigate={navigate} />
      ) : route.page === 'runs' ? (
        <BacktestRuns runId={route.runId} route={route} navigate={navigate} />
      ) : route.page === 'experiments' ? (
        <ExperimentLab experimentId={route.experimentId} route={route} navigate={navigate} />
      ) : (
        <PortfolioStrategyLab runId={route.portfolioRunId} route={route} navigate={navigate} />
      )}
    </main>
  )
}

export default StrategyWorkbench
