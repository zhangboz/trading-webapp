import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  getStrategyVersion,
  listDatasets,
  listStrategies,
  runSavedStrategy,
  saveStrategySource,
  validateStrategySource
} from '../services/api'
import { sourceBadgeLabel } from '../utils/sourceProvenance'
import { parameterDefaults, resetParametersForSchema } from '../utils/strategyParameters'
import { DatasetIdentity } from './DatasetWorkbench'

function parseMetadata(source) {
  const read = key => {
    const match = source.match(new RegExp(`^${key}\\s+("(?:[^"\\\\]|\\\\.)*")\\s*$`, 'm'))
    if (!match) return ''
    try { return JSON.parse(match[1]) } catch { return '' }
  }
  const header = source.match(/^strategy\s+([a-z][a-z0-9-]*)\s+version\s+(\d+)\s*$/m)
  return {
    id: header?.[1] || '',
    version: Number(header?.[2] || 1),
    name: read('name'),
    description: read('description'),
    summary: read('summary')
  }
}

function replaceDirective(source, key, value) {
  const line = `${key} ${JSON.stringify(value)}`
  const pattern = new RegExp(`^${key}\\s+.*$`, 'm')
  if (pattern.test(source)) return source.replace(pattern, line)
  const firstNewline = source.indexOf('\n')
  return firstNewline === -1 ? `${source}\n${line}` : `${source.slice(0, firstNewline + 1)}${line}\n${source.slice(firstNewline + 1)}`
}

function replaceVersion(source, version) {
  return source.replace(/^(strategy\s+[a-z][a-z0-9-]*\s+version\s+)\d+\s*$/m, `$1${version}`)
}

function StrategyEditor({ navigate }) {
  const loadRequest = useRef(0)
  const [strategies, setStrategies] = useState([])
  const [selectedId, setSelectedId] = useState('sma-crossover')
  const [source, setSource] = useState('')
  const [metadata, setMetadata] = useState({ id: '', version: 1, name: '', description: '', summary: '' })
  const [compilation, setCompilation] = useState(null)
  const [saved, setSaved] = useState(null)
  const [savedSource, setSavedSource] = useState('')
  const [parameters, setParameters] = useState({})
  const [datasets, setDatasets] = useState([])
  const [datasetId, setDatasetId] = useState('')
  const [runForm, setRunForm] = useState({ startingCash: '10000' })
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const loadList = useCallback(async () => {
    const items = await listStrategies()
    setStrategies(items)
    return items
  }, [])

  const loadVersion = useCallback(async (id, version) => {
    const requestId = loadRequest.current + 1
    loadRequest.current = requestId
    setBusy('loading')
    setError(null)
    try {
      const strategy = await getStrategyVersion(id, version)
      if (loadRequest.current !== requestId) return
      setSelectedId(id)
      setSource(strategy.source)
      setMetadata(parseMetadata(strategy.source))
      setSaved(strategy)
      setSavedSource(strategy.source)
      setCompilation({
        ok: true,
        language: strategy.language,
        languageVersion: strategy.languageVersion,
        sourceHash: strategy.contentHash,
        astHash: strategy.astHash,
        parameterSchema: strategy.parameterSchema,
        diagnostics: []
      })
      setParameters(parameterDefaults(strategy.parameterSchema))
    } catch (requestError) {
      if (loadRequest.current === requestId) setError(requestError.message)
    } finally {
      if (loadRequest.current === requestId) setBusy('')
    }
  }, [])

  useEffect(() => {
    loadList()
      .then(items => {
        const preferred = items.find(item => item.id === 'sma-crossover') || items[0]
        if (preferred) return loadVersion(preferred.id, preferred.latestVersion)
        return null
      })
      .catch(requestError => setError(requestError.message))
  }, [loadList, loadVersion])

  useEffect(() => {
    listDatasets().then(items => {
      setDatasets(items)
      const preferred = items.find(item => item.provider.kind !== 'demo') || items[0]
      setDatasetId(previous => previous || preferred?.id || '')
    }).catch(requestError => setError(requestError.message))
  }, [])

  const isExactSavedSource = Boolean(saved && source === savedSource)
  const schema = compilation?.ok
    ? compilation.parameterSchema
    : (isExactSavedSource ? saved?.parameterSchema : null)

  const editSource = nextSource => {
    let adjusted = nextSource
    const nextMetadata = parseMetadata(nextSource)
    if (
      saved
      && source === savedSource
      && nextMetadata.id === saved.id
      && nextMetadata.version === saved.version
    ) adjusted = replaceVersion(nextSource, saved.version + 1)
    setSource(adjusted)
    setMetadata(parseMetadata(adjusted))
    setCompilation(null)
    setError(null)
    setNotice(null)
  }

  const editMetadata = (key, value) => {
    let nextSource = replaceDirective(source, key, value)
    if (saved && source === savedSource) nextSource = replaceVersion(nextSource, saved.version + 1)
    setSource(nextSource)
    setMetadata(parseMetadata(nextSource))
    setCompilation(null)
    setError(null)
    setNotice(null)
  }

  const validate = async () => {
    setBusy('validating')
    setError(null)
    setNotice(null)
    try {
      const result = await validateStrategySource(source)
      setCompilation(result)
      if (result.ok) {
        setParameters(resetParametersForSchema(result.parameterSchema))
        setNotice('Compilation succeeded. The canonical AST is ready to save.')
      }
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  const save = async () => {
    setBusy('saving')
    setError(null)
    setNotice(null)
    try {
      const result = await saveStrategySource(source)
      setSaved(result.strategy)
      setSavedSource(result.strategy.source)
      setCompilation({
        ok: true,
        language: result.strategy.language,
        languageVersion: result.strategy.languageVersion,
        sourceHash: result.strategy.contentHash,
        astHash: result.strategy.astHash,
        parameterSchema: result.strategy.parameterSchema,
        diagnostics: []
      })
      setParameters(resetParametersForSchema(result.strategy.parameterSchema))
      setNotice(result.created ? `Saved immutable version ${result.strategy.version}.` : 'That exact version was already saved.')
      await loadList()
    } catch (requestError) {
      setCompilation(previous => previous || { ok: false, diagnostics: requestError.details || [] })
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  const run = async () => {
    if (!isExactSavedSource) {
      setError('Validate and save this exact source version before running it.')
      return
    }
    if (!selectedDataset?.currentSnapshot?.id) {
      setError('Choose a persisted dataset snapshot before running this strategy.')
      return
    }
    setBusy('running')
    setError(null)
    try {
      const normalizedParameters = Object.fromEntries(Object.entries(parameters).map(([name, value]) => {
        const definition = schema.properties[name]
        if (definition.type === 'boolean') return [name, value === true || value === 'true']
        return [name, Number(value)]
      }))
      const result = await runSavedStrategy(saved.id, saved.version, {
        marketDataSnapshotId: selectedDataset.currentSnapshot.id,
        startingCash: Number(runForm.startingCash),
        parameters: normalizedParameters
      })
      navigate({ page: 'runs', runId: result.id })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  const parameterEntries = useMemo(() => Object.entries(schema?.properties || {}), [schema])
  const selectedDataset = useMemo(() => datasets.find(item => item.id === datasetId) || null, [datasets, datasetId])
  const sourceStatus = isExactSavedSource
    ? { kind: 'saved', title: `Saved immutable version ${saved.version}`, detail: 'This exact source is ready to run.' }
    : compilation?.ok
      ? { kind: 'valid', title: 'Validated draft', detail: 'Save this exact source before running it.' }
      : compilation?.ok === false
        ? { kind: 'invalid', title: 'Draft has compiler errors', detail: 'Resolve the diagnostics before saving or running.' }
        : { kind: 'draft', title: 'Unsaved draft', detail: 'Validate the edited source, then save an immutable version.' }

  return (
    <div className="strategy-workspace-grid">
      <aside className="strategy-library card" aria-label="Strategy templates and versions">
        <div className="card-heading-row">
          <h2 className="card-title">Strategies & templates</h2>
          <span className="count-badge">{strategies.length}</span>
        </div>
        <p className="workbench-help">Seeded examples and your immutable saved versions.</p>
        <div className="strategy-library-list">
          {strategies.map(strategy => (
            <button
              key={strategy.id}
              type="button"
              className={selectedId === strategy.id ? 'active' : ''}
              onClick={() => loadVersion(strategy.id, strategy.latestVersion)}
            >
              <strong>{strategy.name}</strong>
              <span>{strategy.id} · v{strategy.latestVersion}</span>
            </button>
          ))}
        </div>
      </aside>

      <section className="strategy-editor card" aria-labelledby="strategy-editor-title">
        <div className="strategy-editor-heading">
          <div>
            <p className="card-title">Restricted source editor</p>
            <h2 id="strategy-editor-title">{metadata.name || 'Strategy source'}</h2>
          </div>
          <span className="language-badge">Trading DSL v1</span>
        </div>
        <p className="dsl-safety-note">
          This is a restricted trading language—not Python or JavaScript. It has no imports, network, filesystem, process, clock, or arbitrary-code access.
        </p>

        <div className="metadata-fields">
          <label>
            <span>Name</span>
            <input value={metadata.name} onChange={event => editMetadata('name', event.target.value)} />
          </label>
          <label className="metadata-wide">
            <span>Description</span>
            <textarea rows="2" value={metadata.description} onChange={event => editMetadata('description', event.target.value)} />
          </label>
          <label className="metadata-wide">
            <span>Human-readable pseudocode / summary</span>
            <textarea rows="2" value={metadata.summary} onChange={event => editMetadata('summary', event.target.value)} />
          </label>
        </div>

        <details className="code-panel" open>
          <summary>Exact strategy source executed by the engine</summary>
          <textarea
            className="strategy-code-editor"
            aria-label="Exact strategy source"
            value={source}
            onChange={event => editSource(event.target.value)}
            spellCheck="false"
          />
        </details>

        <div className="strategy-actions">
          <button type="button" onClick={validate} disabled={Boolean(busy)}>Validate / Compile</button>
          <button type="button" onClick={save} disabled={Boolean(busy) || !source || compilation?.ok === false}>Save version</button>
          <button type="button" className="primary" onClick={run} disabled={Boolean(busy) || !isExactSavedSource || !selectedDataset?.currentSnapshot?.id}>Run with selected snapshot</button>
        </div>

        <div className={`strategy-source-status strategy-source-status-${sourceStatus.kind}`} aria-live="polite">
          <strong>{sourceStatus.title}</strong>
          <span>{sourceStatus.detail}</span>
        </div>
        {busy && <div className="inline-notice" aria-live="polite">{busy}…</div>}
        {error && <div className="error-message">{error}</div>}
        {notice && <div className="success-banner">{notice}</div>}

        {compilation && (
          <section className={`compilation-panel ${compilation.ok ? 'valid' : 'invalid'}`} aria-label="Compilation result">
            <div>
              <strong>{compilation.ok ? 'Valid strategy' : 'Compilation failed'}</strong>
              <span>{compilation.ok ? `${compilation.language} v${compilation.languageVersion}` : `${compilation.diagnostics?.length || 0} diagnostic(s)`}</span>
            </div>
            {compilation.sourceHash && <code>source {compilation.sourceHash}</code>}
            {compilation.astHash && <code>AST {compilation.astHash}</code>}
            {compilation.diagnostics?.length > 0 && (
              <ol className="diagnostics-list">
                {compilation.diagnostics.map((item, index) => (
                  <li key={`${item.code}-${item.line}-${item.column}-${index}`}>
                    <code>{item.code}</code>
                    <strong>Line {item.line}, column {item.column}</strong>
                    <span>{item.message}</span>
                    {item.hint && <small>{item.hint}</small>}
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}

        {parameterEntries.length > 0 && (
          <section className="strategy-parameters" aria-labelledby="strategy-parameters-title">
            <h3 id="strategy-parameters-title">Configurable parameters</h3>
            <div>
              {parameterEntries.map(([name, definition]) => (
                <label key={name}>
                  <span>{name}</span>
                  {definition.type === 'boolean' ? (
                    <select value={String(parameters[name])} onChange={event => setParameters(previous => ({ ...previous, [name]: event.target.value }))}>
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                  ) : (
                    <input
                      type="number"
                      value={parameters[name] ?? definition.default}
                      min={definition.minimum}
                      max={definition.maximum}
                      step={definition.type === 'integer' ? 1 : 'any'}
                      onChange={event => setParameters(previous => ({ ...previous, [name]: event.target.value }))}
                    />
                  )}
                  <small>Default {String(definition.default)}{definition.minimum != null ? ` · min ${definition.minimum}` : ''}{definition.maximum != null ? ` · max ${definition.maximum}` : ''}</small>
                </label>
              ))}
            </div>
          </section>
        )}

        <section className="run-settings" aria-labelledby="run-settings-title">
          <h3 id="run-settings-title">Backtest dataset and cash</h3>
          <p className="workbench-help">The selected immutable snapshot fixes the symbol, timeframe, date range, bars, provenance, and hash.</p>
          <div>
            <label className="run-dataset-select"><span>Immutable dataset snapshot</span><select value={datasetId} onChange={event => setDatasetId(event.target.value)}><option value="">Choose a dataset</option>{datasets.map(item => <option key={item.id} value={item.id}>[{sourceBadgeLabel(item.provider.kind)}] {item.name} · {item.symbol} {item.timeframe}</option>)}</select></label>
            <label><span>Starting cash</span><input type="number" min="100" value={runForm.startingCash} onChange={event => setRunForm(previous => ({ ...previous, startingCash: event.target.value }))} /></label>
          </div>
          {selectedDataset ? <DatasetIdentity dataset={selectedDataset} /> : <div className="inline-notice">No dataset selected. Create or import one in Datasets.</div>}
          <button type="button" className="dataset-manage-link" onClick={() => navigate({ page: 'datasets', ...(selectedDataset ? { datasetId: selectedDataset.id } : {}) })}>Open dataset evidence</button>
        </section>
      </section>
    </div>
  )
}

export default StrategyEditor
