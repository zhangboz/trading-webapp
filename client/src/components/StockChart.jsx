import { useEffect, useMemo, useRef } from 'react'
import { createChart, ColorType } from 'lightweight-charts'

function arraysEqual(previous, next, pointsEqual) {
  return previous.length === next.length
    && previous.every((point, index) => pointsEqual(point, next[index]))
}

function candlePointsEqual(previous, next) {
  return previous?.time === next?.time
    && previous.open === next.open
    && previous.high === next.high
    && previous.low === next.low
    && previous.close === next.close
}

function volumePointsEqual(previous, next) {
  return previous?.time === next?.time
    && previous.value === next.value
    && previous.color === next.color
}

// `update` can safely replace the latest point and append points after it. Any
// other change (for example, a rolling period dropping its first candle) needs
// a full replacement.
function incrementalUpdates(previous, next, pointsEqual) {
  if (previous.length === 0 || next.length < previous.length) return null

  if (next.length === previous.length) {
    const unchangedPrefix = previous
      .slice(0, -1)
      .every((point, index) => pointsEqual(point, next[index]))
    const latestHasSameTime = previous.at(-1)?.time === next.at(-1)?.time

    return unchangedPrefix && latestHasSameTime ? [next.at(-1)] : null
  }

  const unchangedPrefix = previous.every((point, index) => pointsEqual(point, next[index]))
  if (unchangedPrefix) return next.slice(previous.length)

  const prefixBeforeLatestIsUnchanged = previous
    .slice(0, -1)
    .every((point, index) => pointsEqual(point, next[index]))
  const latestHasSameTime = previous.at(-1)?.time === next[previous.length - 1]?.time

  return prefixBeforeLatestIsUnchanged && latestHasSameTime
    ? next.slice(previous.length - 1)
    : null
}

function visibleRangeForPeriod(candles, days) {
  const last = candles.at(-1)
  if (!last) return null
  const cutoff = new Date(`${last.time}T00:00:00.000Z`)
  cutoff.setUTCDate(cutoff.getUTCDate() - Number(days || 365))
  const cutoffDate = cutoff.toISOString().slice(0, 10)
  const first = candles.find((candle) => candle.time >= cutoffDate) || candles[0]
  return first.time === last.time ? null : { from: first.time, to: last.time }
}

function StockChart({ data, symbol, period, onPeriodChange }) {
  const chartContainerRef = useRef()
  const chartRef = useRef()
  const candleSeriesRef = useRef()
  const volumeSeriesRef = useRef()
  const previousCandleDataRef = useRef([])
  const previousVolumeDataRef = useRef([])
  const dataContextRef = useRef(null)
  const fittedContextRef = useRef(null)

  useEffect(() => {
    if (!chartContainerRef.current) return undefined

    const chart = createChart(chartContainerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: '#161b22' },
        textColor: '#aab4c0'
      },
      grid: {
        vertLines: { color: '#252c35' },
        horzLines: { color: '#252c35' }
      },
      width: chartContainerRef.current.clientWidth,
      height: 400,
      crosshair: { mode: 1 },
      rightPriceScale: { borderColor: '#303842' },
      timeScale: { borderColor: '#303842', timeVisible: true }
    })

    chartRef.current = chart
    candleSeriesRef.current = chart.addCandlestickSeries({
      upColor: '#3fb950',
      downColor: '#f85149',
      borderDownColor: '#f85149',
      borderUpColor: '#3fb950',
      wickDownColor: '#f85149',
      wickUpColor: '#3fb950'
    })
    volumeSeriesRef.current = chart.addHistogramSeries({
      color: '#58a6ff',
      priceFormat: { type: 'volume' },
      priceScaleId: ''
    })
    chart.priceScale('').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } })
    previousCandleDataRef.current = []
    previousVolumeDataRef.current = []
    dataContextRef.current = null
    fittedContextRef.current = null

    const resizeChart = () => {
      if (!chartContainerRef.current) return
      const width = chartContainerRef.current.clientWidth
      const height = width < 540 ? 300 : 400
      chart.applyOptions({ width, height })
    }
    const resizeObserver = new ResizeObserver(resizeChart)
    resizeObserver.observe(chartContainerRef.current)
    resizeChart()

    return () => {
      resizeObserver.disconnect()
      chart.remove()
      chartRef.current = null
      candleSeriesRef.current = null
      volumeSeriesRef.current = null
      previousCandleDataRef.current = []
      previousVolumeDataRef.current = []
      dataContextRef.current = null
      fittedContextRef.current = null
    }
  }, [])

  const { candleData, volumeData } = useMemo(() => {
    if (!Array.isArray(data)) {
      return { candleData: [], volumeData: [] }
    }

    const uniqueByDate = new Map()
    data.forEach((point) => {
      if (point?.date) uniqueByDate.set(point.date, point)
    })

    const normalized = Array.from(uniqueByDate.values())
      .sort((a, b) => a.date.localeCompare(b.date))
    const validPricePoints = normalized
      .filter((point) => ['open', 'high', 'low', 'close']
        .every((field) => Number.isFinite(Number(point[field]))))
    const candles = validPricePoints.map((point) => ({
      time: point.date,
      open: Number(point.open),
      high: Number(point.high),
      low: Number(point.low),
      close: Number(point.close)
    }))
    const volumes = validPricePoints
      .filter((point) => Number.isFinite(Number(point.volume)))
      .map((point) => ({
        time: point.date,
        value: Number(point.volume),
        color: Number(point.close) >= Number(point.open)
          ? 'rgba(63, 185, 80, 0.32)'
          : 'rgba(248, 81, 73, 0.32)'
      }))

    return { candleData: candles, volumeData: volumes }
  }, [data])

  useEffect(() => {
    const chart = chartRef.current
    const candleSeries = candleSeriesRef.current
    const volumeSeries = volumeSeriesRef.current
    if (!chart || !candleSeries || !volumeSeries) return

    const context = JSON.stringify([symbol, period])
    const contextChanged = dataContextRef.current !== context
    const needsFirstFit = fittedContextRef.current !== context && candleData.length > 0

    if (contextChanged || needsFirstFit) {
      // lightweight-charts normalizes `time` values in place. Pass copies so
      // React's memoized data and accessibility summary remain immutable.
      candleSeries.setData(candleData.map((point) => ({ ...point })))
      volumeSeries.setData(volumeData.map((point) => ({ ...point })))
      dataContextRef.current = context
      previousCandleDataRef.current = candleData
      previousVolumeDataRef.current = volumeData

      if (candleData.length > 0) {
        const periodRange = visibleRangeForPeriod(candleData, period)
        if (periodRange) chart.timeScale().setVisibleRange(periodRange)
        else chart.timeScale().fitContent()
        fittedContextRef.current = context
      }
      return
    }

    const previousCandles = previousCandleDataRef.current
    const previousVolumes = previousVolumeDataRef.current
    const candlesUnchanged = arraysEqual(previousCandles, candleData, candlePointsEqual)
    const volumesUnchanged = arraysEqual(previousVolumes, volumeData, volumePointsEqual)
    if (candlesUnchanged && volumesUnchanged) return

    const candleUpdates = candlesUnchanged
      ? []
      : incrementalUpdates(previousCandles, candleData, candlePointsEqual)
    const volumeUpdates = volumesUnchanged
      ? []
      : incrementalUpdates(previousVolumes, volumeData, volumePointsEqual)
    const replacesCandles = candleUpdates === null
    const replacesVolumes = volumeUpdates === null
    const visibleLogicalRange = chart.timeScale().getVisibleLogicalRange()
    const appendedCount = Math.max(0, candleData.length - previousCandles.length)
    const wasFollowingLatest = Boolean(
      visibleLogicalRange
      && visibleLogicalRange.to >= previousCandles.length - 1.5
    )
    const visibleRange = replacesCandles || replacesVolumes
      ? chart.timeScale().getVisibleRange()
      : null

    if (replacesCandles) candleSeries.setData(candleData.map((point) => ({ ...point })))
    else candleUpdates.forEach((point) => candleSeries.update({ ...point }))

    if (replacesVolumes) volumeSeries.setData(volumeData.map((point) => ({ ...point })))
    else volumeUpdates.forEach((point) => volumeSeries.update({ ...point }))

    // A rolling date window occasionally removes an old point. Restoring the
    // visible time range prevents that necessary setData call from moving a
    // user's zoomed or scrolled viewport.
    if (visibleRange) chart.timeScale().setVisibleRange(visibleRange)
    else if (appendedCount > 0 && wasFollowingLatest && visibleLogicalRange) {
      // Follow a newly appended candle without re-fitting or changing the
      // user's current zoom width.
      chart.timeScale().setVisibleLogicalRange({
        from: visibleLogicalRange.from + appendedCount,
        to: visibleLogicalRange.to + appendedCount
      })
    }

    previousCandleDataRef.current = candleData
    previousVolumeDataRef.current = volumeData
  }, [candleData, period, symbol, volumeData])

  const periods = [
    { label: '1W', days: 7 },
    { label: '1M', days: 30 },
    { label: '3M', days: 90 },
    { label: '6M', days: 180 },
    { label: '1Y', days: 365 }
  ]
  const firstPoint = candleData[0]
  const lastPoint = candleData[candleData.length - 1]
  const chartDescription = candleData.length > 0
    ? `${symbol} price chart with ${candleData.length} daily points from ${firstPoint.time} through ${lastPoint.time}. Latest close $${lastPoint.close.toFixed(2)}.`
    : `${symbol} price chart. No price history is available for this period.`

  return (
    <section className="chart-container" aria-label={`${symbol} price history`}>
      <div className="chart-header">
        <div>
          <h2 className="chart-title">{symbol} price history</h2>
          <span className="chart-subtitle">Candles and daily volume</span>
        </div>
        <div className="period-selectors" role="group" aria-label="Chart period">
          {periods.map((chartPeriod) => (
            <button
              type="button"
              key={chartPeriod.label}
              className={`period-btn ${period === chartPeriod.days ? 'active' : ''}`}
              onClick={() => onPeriodChange(chartPeriod.days)}
              aria-pressed={period === chartPeriod.days}
            >
              {chartPeriod.label}
            </button>
          ))}
        </div>
      </div>
      <p className="sr-only">{chartDescription}</p>
      <div className="chart-stage">
        <div ref={chartContainerRef} className="chart" aria-hidden="true" />
        {candleData.length === 0 && (
          <div className="chart-empty" role="status">
            <strong>No chart data yet</strong>
            <span>Try another period or ticker.</span>
          </div>
        )}
      </div>
    </section>
  )
}

export default StockChart
