export const DEFAULT_MAX_CHART_POINTS = 1200

export function downsampleSeries(values, maxPoints = DEFAULT_MAX_CHART_POINTS) {
  const finite = []
  for (let index = 0; index < (values?.length || 0); index += 1) {
    const value = Number(values[index])
    if (Number.isFinite(value)) finite.push({ index, value })
  }
  if (finite.length <= maxPoints || maxPoints < 4) return finite

  const output = [finite[0]]
  const bucketCount = Math.max(1, Math.floor((maxPoints - 2) / 2))
  const interiorCount = finite.length - 2
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = 1 + Math.floor(bucket * interiorCount / bucketCount)
    const end = 1 + Math.floor((bucket + 1) * interiorCount / bucketCount)
    let minimum = finite[start]
    let maximum = finite[start]
    for (let index = start + 1; index < end; index += 1) {
      if (finite[index].value < minimum.value) minimum = finite[index]
      if (finite[index].value > maximum.value) maximum = finite[index]
    }
    if (!minimum || !maximum) continue
    if (minimum.index <= maximum.index) {
      output.push(minimum)
      if (maximum.index !== minimum.index) output.push(maximum)
    } else {
      output.push(maximum, minimum)
    }
  }
  output.push(finite.at(-1))
  return output
}

export function seriesBounds(points) {
  if (!points?.length) return null
  let minimum = points[0].value
  let maximum = points[0].value
  for (let index = 1; index < points.length; index += 1) {
    minimum = Math.min(minimum, points[index].value)
    maximum = Math.max(maximum, points[index].value)
  }
  return { minimum, maximum }
}
