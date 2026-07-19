export function shortRunId(id) {
  return String(id || '').slice(-12)
}

export function reproductionRelationship(run) {
  const parentId = run?.executionSettings?.reproducedFrom
  return parentId ? `Reproduction of ${shortRunId(parentId)}` : null
}
