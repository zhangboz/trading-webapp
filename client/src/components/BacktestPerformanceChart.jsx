import { useEffect, useMemo, useRef } from 'react'
import { ColorType, createChart } from 'lightweight-charts'
import { prepareBacktestChartHistory, worstDrawdownPercent } from '../utils/backtestChart'

function baseChartOptions(container, height) {
  return {
    width: container.clientWidth,
    height,
    layout: {
      background: { type: ColorType.Solid, color: '#11161d' },
      textColor: '#9eabb8'
    },
    grid: {
      vertLines: { color: 'rgba(48, 56, 66, 0.45)' },
      horzLines: { color: 'rgba(48, 56, 66, 0.45)' }
    },
    crosshair: { mode: 1 },
    rightPriceScale: { borderColor: '#303842' },
    timeScale: { borderColor: '#303842', timeVisible: false }
  }
}

function BacktestPerformanceChart({ history, benchmarkReturn }) {
  const equityRef = useRef(null)
  const drawdownRef = useRef(null)
  const points = useMemo(() => prepareBacktestChartHistory(history), [history])

  useEffect(() => {
    if (!equityRef.current || !drawdownRef.current || points.length === 0) return undefined

    const equityChart = createChart(equityRef.current, baseChartOptions(equityRef.current, 280))
    const drawdownChart = createChart(drawdownRef.current, baseChartOptions(drawdownRef.current, 140))
    const equitySeries = equityChart.addAreaSeries({
      lineColor: '#58a6ff',
      topColor: 'rgba(88, 166, 255, 0.24)',
      bottomColor: 'rgba(88, 166, 255, 0.02)',
      lineWidth: 2,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 }
    })
    const drawdownSeries = drawdownChart.addAreaSeries({
      lineColor: '#f85149',
      topColor: 'rgba(248, 81, 73, 0.05)',
      bottomColor: 'rgba(248, 81, 73, 0.28)',
      lineWidth: 2,
      priceFormat: { type: 'custom', formatter: value => `${value.toFixed(1)}%` }
    })

    equitySeries.setData(points.map(point => ({ time: point.time, value: point.equity })))
    drawdownSeries.setData(points.map(point => ({ time: point.time, value: point.drawdown })))
    equityChart.timeScale().fitContent()
    drawdownChart.timeScale().fitContent()

    let syncing = false
    const syncRange = (source, target) => range => {
      if (!range || syncing) return
      syncing = true
      target.timeScale().setVisibleLogicalRange(range)
      syncing = false
    }
    const equityToDrawdown = syncRange(equityChart, drawdownChart)
    const drawdownToEquity = syncRange(drawdownChart, equityChart)
    equityChart.timeScale().subscribeVisibleLogicalRangeChange(equityToDrawdown)
    drawdownChart.timeScale().subscribeVisibleLogicalRangeChange(drawdownToEquity)

    const resize = () => {
      if (!equityRef.current || !drawdownRef.current) return
      equityChart.applyOptions({ width: equityRef.current.clientWidth })
      drawdownChart.applyOptions({ width: drawdownRef.current.clientWidth })
    }
    const observer = new ResizeObserver(resize)
    observer.observe(equityRef.current)
    resize()

    return () => {
      observer.disconnect()
      equityChart.timeScale().unsubscribeVisibleLogicalRangeChange(equityToDrawdown)
      drawdownChart.timeScale().unsubscribeVisibleLogicalRangeChange(drawdownToEquity)
      equityChart.remove()
      drawdownChart.remove()
    }
  }, [points])

  if (points.length === 0) {
    return (
      <section className="backtest-performance-chart chart-fallback" aria-label="Backtest performance chart">
        <strong>No equity history is available for this run.</strong>
      </section>
    )
  }

  const first = points[0]
  const last = points.at(-1)
  const worstDrawdown = worstDrawdownPercent(points)
  const firstLabel = first.timestamp.replace('T', ' ').slice(0, 16)
  const lastLabel = last.timestamp.replace('T', ' ').slice(0, 16)
  const description = `Strategy equity moved from ${first.equity.toFixed(2)} to ${last.equity.toFixed(2)} between ${firstLabel} and ${lastLabel}. Worst drawdown was ${worstDrawdown.toFixed(2)} percent.`

  return (
    <section className="backtest-performance-chart" aria-labelledby="performance-chart-title">
      <div className="chart-panel-heading">
        <div>
          <p className="card-title">Path through time</p>
          <h3 id="performance-chart-title">Strategy equity and drawdown</h3>
        </div>
        <div className="chart-legend" aria-hidden="true">
          <span><i className="legend-strategy" />Strategy equity</span>
          <span><i className="legend-drawdown" />Drawdown</span>
        </div>
      </div>
      <p className="sr-only">{description}</p>
      <div className="chart-panel">
        <span className="chart-panel-label">Strategy equity</span>
        <div ref={equityRef} aria-hidden="true" />
      </div>
      <div className="chart-panel chart-panel-drawdown">
        <span className="chart-panel-label">Drawdown from prior peak</span>
        <div ref={drawdownRef} aria-hidden="true" />
      </div>
      <p className="chart-benchmark-note">
        Buy-and-hold finished at {benchmarkReturn == null ? 'an unavailable return' : `${(Number(benchmarkReturn) * 100).toFixed(2)}%`}.
        Its daily path is not stored for this run, so the chart does not imply one.
      </p>
    </section>
  )
}

export default BacktestPerformanceChart
