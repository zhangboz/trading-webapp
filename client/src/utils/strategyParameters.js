export function parameterDefaults(schema) {
  return Object.fromEntries(
    Object.entries(schema?.properties || {}).map(([name, definition]) => [name, String(definition.default)])
  )
}

export function resetParametersForSchema(schema) {
  return parameterDefaults(schema)
}
