import { DEFAULT_MAX_CHART_POINTS, downsampleSeries } from './chartSeries.js'

function unixTime(timestamp) {
  if (!timestamp) return null
  const milliseconds = Date.parse(String(timestamp))
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : null
}

export function prepareBacktestChartHistory(history, maxPoints = DEFAULT_MAX_CHART_POINTS) {
  const byTimestamp = new Map()
  for (const point of history || []) {
    const time = unixTime(point.timestamp)
    const equity = Number(point.equity)
    const drawdown = Number(point.drawdown)
    if (time == null || !Number.isFinite(equity)) continue
    byTimestamp.set(time, {
      time,
      timestamp: String(point.timestamp),
      equity,
      drawdown: Number.isFinite(drawdown) ? -Math.abs(drawdown * 100) : 0
    })
  }

  const points = [...byTimestamp.values()].sort((left, right) => left.time - right.time)
  if (points.length <= maxPoints) return points

  const retainedIndices = new Set([
    ...downsampleSeries(points.map(point => point.equity), maxPoints).map(point => point.index),
    ...downsampleSeries(points.map(point => point.drawdown), maxPoints).map(point => point.index)
  ])
  return [...retainedIndices].sort((left, right) => left - right).map(index => points[index])
}

export function worstDrawdownPercent(points) {
  let worst = 0
  for (const point of points || []) {
    const drawdown = Number(point.drawdown)
    if (Number.isFinite(drawdown)) worst = Math.min(worst, drawdown)
  }
  return Math.abs(worst)
}
