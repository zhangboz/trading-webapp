export function parameterDefaults(schema) {
  return Object.fromEntries(
    Object.entries(schema?.properties || {}).map(([name, definition]) => [name, String(definition.default)])
  )
}

export function resetParametersForSchema(schema) {
  return parameterDefaults(schema)
}

export function reconcileParametersForSchema(schema, current = {}) {
  return Object.fromEntries(
    Object.entries(schema?.properties || {}).map(([name, definition]) => [
      name,
      current[name] === undefined ? String(definition.default) : current[name]
    ])
  )
}
