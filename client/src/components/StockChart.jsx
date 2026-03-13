import { useEffect, useRef, useState } from 'react'
import { createChart, ColorType } from 'lightweight-charts'

function StockChart({ data, symbol, period, onPeriodChange }) {
  const chartContainerRef = useRef()
  const chartRef = useRef()
  const candleSeriesRef = useRef()
  const volumeSeriesRef = useRef()

  useEffect(() => {
    if (!chartContainerRef.current) return

    const chart = createChart(chartContainerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: '#161b22' },
        textColor: '#8b949e',
      },
      grid: {
        color: '#30363d',
      },
      width: chartContainerRef.current.clientWidth,
      height: 400,
      crosshair: {
        mode: 1,
      },
      rightPriceScale: {
        borderColor: '#30363d',
      },
      timeScale: {
        borderColor: '#30363d',
        timeVisible: true,
      },
    })

    chartRef.current = chart

    // Candlestick series
    const candleSeries = chart.addCandlestickSeries({
      upColor: '#3fb950',
      downColor: '#f85149',
      borderDownColor: '#f85149',
      borderUpColor: '#3fb950',
      wickDownColor: '#f85149',
      wickUpColor: '#3fb950',
    })
    candleSeriesRef.current = candleSeries

    // Volume series
    const volumeSeries = chart.addHistogramSeries({
      color: '#58a6ff',
      priceFormat: {
        type: 'volume',
      },
      priceScaleId: '',
    })
    volumeSeriesRef.current = volumeSeries

    chart.priceScale('').applyOptions({
      scaleMargins: {
        top: 0.8,
        bottom: 0,
      },
    })

    // Handle resize
    const handleResize = () => {
      if (chartContainerRef.current) {
        chart.applyOptions({ width: chartContainerRef.current.clientWidth })
      }
    }
    window.addEventListener('resize', handleResize)

    return () => {
      window.removeEventListener('resize', handleResize)
      chart.remove()
    }
  }, [])

  useEffect(() => {
    if (!data || !candleSeriesRef.current) return

    // Deduplicate data by date (keep most recent entry per date)
    const seenDates = new Set()
    const dedupedData = []
    for (let i = data.length - 1; i >= 0; i--) {
      const d = data[i]
      if (!seenDates.has(d.date)) {
        seenDates.add(d.date)
        dedupedData.unshift(d)
      }
    }

    // Sort by date ascending
    dedupedData.sort((a, b) => a.date.localeCompare(b.date))

    // Transform data for lightweight-charts
    const candleData = dedupedData.map(d => ({
      time: d.date,
      open: d.open,
      high: d.high,
      low: d.low,
      close: d.close,
    }))

    const volumeData = dedupedData.map(d => ({
      time: d.date,
      value: d.volume,
      color: d.close >= d.open ? 'rgba(63, 185, 80, 0.3)' : 'rgba(248, 81, 73, 0.3)',
    }))

    candleSeriesRef.current.setData(candleData)
    volumeSeriesRef.current.setData(volumeData)
    chartRef.current.timeScale().fitContent()
  }, [data])

  const periods = [
    { label: '1W', days: 7 },
    { label: '1M', days: 30 },
    { label: '3M', days: 90 },
    { label: '6M', days: 180 },
    { label: '1Y', days: 365 },
  ]

  return (
    <div className="chart-container">
      <div className="chart-header">
        <div className="chart-title">{symbol}</div>
        <div className="period-selectors">
          {periods.map(p => (
            <button
              key={p.label}
              className={`period-btn ${period === p.days ? 'active' : ''}`}
              onClick={() => onPeriodChange(p.days)}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      <div ref={chartContainerRef} className="chart" />
    </div>
  )
}

export default StockChart
