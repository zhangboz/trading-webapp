import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  getStrategy,
  getStrategyVersion,
  listDatasets,
  listStrategies,
  runSavedStrategy,
  saveStrategySource,
  validateStrategySource
} from '../services/api'
import { sourceBadgeLabel } from '../utils/sourceProvenance'
import { parameterDefaults, reconcileParametersForSchema, resetParametersForSchema } from '../utils/strategyParameters'
import {
  getSourceDiagnosticOffset,
  getStrategyWorkflowAction,
  STRATEGY_WORKFLOW_ACTIONS
} from '../utils/strategyWorkflow'
import { DatasetIdentity } from './DatasetWorkbench'

const UNSAVED_DRAFT_MESSAGE = 'You have unsaved strategy changes. Leave this page and discard them?'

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

function duplicateSource(source, id, name) {
  const withIdentity = source.replace(
    /^(strategy\s+)[a-z][a-z0-9-]*(\s+version\s+)\d+\s*$/m,
    (_, prefix, versionLabel) => `${prefix}${id}${versionLabel}1`
  )
  return replaceDirective(withIdentity, 'name', name)
}

function nextCopyId(sourceId, strategies) {
  const existingIds = new Set(strategies.map(item => item.id))
  const root = `${sourceId || 'strategy'}-copy`
  let candidate = root
  let suffix = 2
  while (existingIds.has(candidate)) {
    candidate = `${root}-${suffix}`
    suffix += 1
  }
  return candidate
}

function humanizeIdentifier(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/^./, character => character.toUpperCase())
}

function formatVersionDate(value) {
  if (!value) return ''
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(parsed)
}

function StrategyEditor({ navigate, route = {} }) {
  const loadRequest = useRef(0)
  const sourceEditorRef = useRef(null)
  const datasetSelectRef = useRef(null)
  const runSettingsRef = useRef(null)
  const unsavedDraftRef = useRef(false)
  const acceptedHashRef = useRef(typeof window === 'undefined' ? '#/strategies' : window.location.hash)

  const [strategies, setStrategies] = useState([])
  const [selectedId, setSelectedId] = useState('sma-crossover')
  const [versionHistory, setVersionHistory] = useState([])
  const [source, setSource] = useState('')
  const [metadata, setMetadata] = useState({ id: '', version: 1, name: '', description: '', summary: '' })
  const [compilation, setCompilation] = useState(null)
  const [saved, setSaved] = useState(null)
  const [savedSource, setSavedSource] = useState('')
  const [baseSchema, setBaseSchema] = useState(null)
  const [parameters, setParameters] = useState({})
  const [datasets, setDatasets] = useState([])
  const [datasetId, setDatasetId] = useState('')
  const [runForm, setRunForm] = useState({ startingCash: '10000' })
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const requestedStrategyId = route.strategyId || route.strategy || ''
  const requestedVersion = Number(route.version) || null
  const requestedDatasetId = route.datasetId || route.dataset || ''
  const requestedSnapshotId = route.snapshotId || route.snapshot || ''
  const originatingRunId = route.fromRun || ''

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
    setNotice(null)
    try {
      const [strategy, details] = await Promise.all([
        getStrategyVersion(id, version),
        getStrategy(id).catch(() => null)
      ])
      if (loadRequest.current !== requestId) return
      setSelectedId(id)
      setVersionHistory(details?.versions || [strategy])
      setSource(strategy.source)
      setMetadata(parseMetadata(strategy.source))
      setSaved(strategy)
      setSavedSource(strategy.source)
      setBaseSchema(strategy.parameterSchema)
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
      setAdvancedOpen(false)
    } catch (requestError) {
      if (loadRequest.current === requestId) setError(requestError.message)
    } finally {
      if (loadRequest.current === requestId) setBusy('')
    }
  }, [])

  useEffect(() => {
    let active = true
    loadList()
      .then(items => {
        if (!active) return null
        const preferred = items.find(item => item.id === requestedStrategyId)
          || items.find(item => item.id === 'sma-crossover')
          || items[0]
        if (preferred) {
          const version = preferred.id === requestedStrategyId && requestedVersion
            ? requestedVersion
            : preferred.latestVersion
          return loadVersion(preferred.id, version)
        }
        return null
      })
      .catch(requestError => {
        if (active) setError(requestError.message)
      })
    return () => { active = false }
  }, [loadList, loadVersion, requestedStrategyId, requestedVersion])

  useEffect(() => {
    let active = true
    listDatasets().then(items => {
      if (!active) return
      setDatasets(items)
      const preferred = items.find(item => item.id === requestedDatasetId)
        || items.find(item => item.currentSnapshot?.id === requestedSnapshotId)
        || items.find(item => item.currentSnapshot?.id && item.provider?.kind !== 'demo')
        || items.find(item => item.currentSnapshot?.id)
        || items[0]
      setDatasetId(previous => (
        !requestedDatasetId && !requestedSnapshotId && previous && items.some(item => item.id === previous)
          ? previous
          : preferred?.id || ''
      ))
    }).catch(requestError => {
      if (active) setError(requestError.message)
    })
    return () => { active = false }
  }, [requestedDatasetId, requestedSnapshotId])

  const selectedDataset = useMemo(
    () => datasets.find(item => item.id === datasetId) || null,
    [datasets, datasetId]
  )

  useEffect(() => {
    if (route.workflowStep !== 'backtest' || busy === 'loading') return undefined
    const frame = window.requestAnimationFrame(() => {
      const section = runSettingsRef.current
      if (!section) return
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      section.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
      section.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [busy, route.workflowStep])

  const isExactSavedSource = Boolean(saved && source === savedSource)
  const hasUnsavedDraft = savedSource ? source !== savedSource : Boolean(source.trim())
  unsavedDraftRef.current = hasUnsavedDraft

  useEffect(() => {
    const onBeforeUnload = event => {
      if (!unsavedDraftRef.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    const onHashChange = () => {
      const requestedHash = window.location.hash
      if (!unsavedDraftRef.current || window.confirm(UNSAVED_DRAFT_MESSAGE)) {
        acceptedHashRef.current = requestedHash
        return
      }
      window.history.replaceState(window.history.state, '', acceptedHashRef.current || '#/strategies')
    }

    window.addEventListener('beforeunload', onBeforeUnload)
    window.addEventListener('hashchange', onHashChange, true)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('hashchange', onHashChange, true)
    }
  }, [])

  const nextDraftVersion = useMemo(() => {
    const versions = versionHistory.map(item => Number(item.version)).filter(Number.isFinite)
    return Math.max(Number(saved?.version) || 0, ...versions, 0) + 1
  }, [saved?.version, versionHistory])

  const schema = compilation?.ok ? compilation.parameterSchema : baseSchema
  const parameterEntries = useMemo(() => Object.entries(schema?.properties || {}), [schema])

  const parameterProblem = useMemo(() => {
    for (const [name, definition] of parameterEntries) {
      if (definition.type === 'boolean') continue
      const value = Number(parameters[name])
      if (parameters[name] === '' || !Number.isFinite(value)) return `${humanizeIdentifier(name)} must be a number.`
      if (definition.type === 'integer' && !Number.isInteger(value)) return `${humanizeIdentifier(name)} must be a whole number.`
      if (definition.minimum != null && value < definition.minimum) return `${humanizeIdentifier(name)} must be at least ${definition.minimum}.`
      if (definition.maximum != null && value > definition.maximum) return `${humanizeIdentifier(name)} must be at most ${definition.maximum}.`
    }
    return ''
  }, [parameterEntries, parameters])

  const startingCash = Number(runForm.startingCash)
  const cashProblem = !Number.isFinite(startingCash) || startingCash < 100
    ? 'Starting cash must be at least 100.'
    : ''

  const workflowAction = getStrategyWorkflowAction({
    source,
    compilationOk: compilation?.ok ?? null,
    isExactSavedSource,
    hasDataset: Boolean(selectedDataset?.currentSnapshot?.id),
    busy
  })
  const runBlocker = workflowAction.id === STRATEGY_WORKFLOW_ACTIONS.RUN
    ? (parameterProblem || cashProblem)
    : ''
  const actionBlocker = workflowAction.disabledReason || runBlocker
  const primaryDisabled = workflowAction.disabled || Boolean(runBlocker)

  const focusDiagnostic = useCallback(diagnostic => {
    if (!diagnostic) return
    setAdvancedOpen(true)
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const editor = sourceEditorRef.current
        if (!editor) return
        const offset = getSourceDiagnosticOffset(source, diagnostic)
        editor.focus()
        editor.setSelectionRange(offset, Math.min(offset + 1, source.length))
        editor.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    })
  }, [source])

  const clearDraftFeedback = () => {
    setCompilation(null)
    setError(null)
    setNotice(null)
  }

  const editSource = nextSource => {
    let adjusted = nextSource
    const nextMetadata = parseMetadata(nextSource)
    if (
      saved
      && source === savedSource
      && nextMetadata.id === saved.id
      && nextMetadata.version === saved.version
    ) adjusted = replaceVersion(nextSource, nextDraftVersion)
    setSource(adjusted)
    setMetadata(parseMetadata(adjusted))
    clearDraftFeedback()
  }

  const editMetadata = (key, value) => {
    let nextSource = replaceDirective(source, key, value)
    if (saved && source === savedSource) nextSource = replaceVersion(nextSource, nextDraftVersion)
    setSource(nextSource)
    setMetadata(parseMetadata(nextSource))
    clearDraftFeedback()
  }

  const confirmDraftReplacement = () => (
    !hasUnsavedDraft || window.confirm('Discard your unsaved draft and load another saved strategy version?')
  )

  const selectStrategyVersion = (id, version) => {
    if (!confirmDraftReplacement()) return
    unsavedDraftRef.current = false
    navigate({
      page: 'strategies',
      strategyId: id,
      version,
      datasetId: datasetId || undefined,
      snapshotId: selectedDataset?.currentSnapshot?.id,
      fromRun: originatingRunId || undefined,
      workflowStep: route.workflowStep
    })
  }

  const duplicateSelectedStrategy = () => {
    if (!savedSource) return
    if (hasUnsavedDraft && !window.confirm('Discard the current edits and duplicate the saved version instead?')) return

    const original = parseMetadata(savedSource)
    const copyId = nextCopyId(original.id || saved.id, strategies)
    const copyName = `${original.name || saved.name || 'Strategy'} copy`
    const nextSource = duplicateSource(savedSource, copyId, copyName)
    loadRequest.current += 1
    setSelectedId(copyId)
    setVersionHistory([])
    setSource(nextSource)
    setMetadata(parseMetadata(nextSource))
    setSaved(null)
    setSavedSource('')
    setBaseSchema(saved.parameterSchema)
    setCompilation(null)
    setParameters(resetParametersForSchema(saved.parameterSchema))
    setAdvancedOpen(false)
    setError(null)
    setNotice(`Created a new draft from ${original.name || saved.name}. Validate it before saving.`)
  }

  const discardDraft = () => {
    if (saved) loadVersion(saved.id, saved.version)
  }

  const validate = async () => {
    setBusy('validating')
    setError(null)
    setNotice(null)
    try {
      const result = await validateStrategySource(source)
      setCompilation(result)
      if (result.ok) {
        setBaseSchema(result.parameterSchema)
        setParameters(previous => reconcileParametersForSchema(result.parameterSchema, previous))
        setNotice('Validation passed. Review the settings, then save this immutable version.')
      } else {
        setError('The strategy has compiler errors. The first issue is highlighted in Advanced source.')
        focusDiagnostic(result.diagnostics?.[0])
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
      setSelectedId(result.strategy.id)
      setSaved(result.strategy)
      setSavedSource(result.strategy.source)
      setSource(result.strategy.source)
      setMetadata(parseMetadata(result.strategy.source))
      setBaseSchema(result.strategy.parameterSchema)
      setCompilation({
        ok: true,
        language: result.strategy.language,
        languageVersion: result.strategy.languageVersion,
        sourceHash: result.strategy.contentHash,
        astHash: result.strategy.astHash,
        parameterSchema: result.strategy.parameterSchema,
        diagnostics: []
      })
      setParameters(previous => reconcileParametersForSchema(result.strategy.parameterSchema, previous))
      setNotice(result.created ? `Saved immutable version ${result.strategy.version}.` : 'That exact version was already saved.')
      await loadList()
      const details = await getStrategy(result.strategy.id).catch(() => null)
      setVersionHistory(details?.versions || [result.strategy])
      unsavedDraftRef.current = false
      navigate({
        page: 'strategies',
        strategyId: result.strategy.id,
        version: result.strategy.version,
        datasetId: datasetId || undefined,
        snapshotId: selectedDataset?.currentSnapshot?.id,
        fromRun: originatingRunId || undefined,
        workflowStep: route.workflowStep
      })
    } catch (requestError) {
      const diagnostics = Array.isArray(requestError.details) ? requestError.details : []
      if (diagnostics.length) {
        setCompilation({ ok: false, diagnostics })
        focusDiagnostic(diagnostics[0])
      }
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
    if (parameterProblem || cashProblem) {
      setError(parameterProblem || cashProblem)
      return
    }

    setBusy('running')
    setError(null)
    setNotice(null)
    try {
      const normalizedParameters = Object.fromEntries(parameterEntries.map(([name, definition]) => {
        const value = parameters[name]
        if (definition.type === 'boolean') return [name, value === true || value === 'true']
        return [name, Number(value)]
      }))
      const result = await runSavedStrategy(saved.id, saved.version, {
        marketDataSnapshotId: selectedDataset.currentSnapshot.id,
        startingCash,
        parameters: normalizedParameters
      })
      navigate({ page: 'runs', runId: result.id })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy('')
    }
  }

  const chooseDataset = () => {
    const hasReadyDataset = datasets.some(item => item.currentSnapshot?.id)
    if (!hasReadyDataset) {
      navigate({ page: 'datasets' })
      return
    }
    datasetSelectRef.current?.focus()
    datasetSelectRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setNotice('Choose a dataset marked ready, then run the backtest.')
  }

  const performPrimaryAction = () => {
    if (primaryDisabled) return
    if (workflowAction.id === STRATEGY_WORKFLOW_ACTIONS.VALIDATE) validate()
    else if (workflowAction.id === STRATEGY_WORKFLOW_ACTIONS.SAVE) save()
    else if (workflowAction.id === STRATEGY_WORKFLOW_ACTIONS.CHOOSE_DATASET) chooseDataset()
    else if (workflowAction.id === STRATEGY_WORKFLOW_ACTIONS.RUN) run()
  }

  const sourceStatus = isExactSavedSource
    ? {
        kind: 'saved',
        title: `Saved immutable version ${saved.version}`,
        detail: selectedDataset?.currentSnapshot?.id
          ? 'This exact strategy and selected dataset are ready for a backtest.'
          : 'This exact strategy is saved. Choose a ready dataset before running it.'
      }
    : compilation?.ok
      ? { kind: 'valid', title: 'Validated draft', detail: 'Save this exact draft to make it runnable and reproducible.' }
      : compilation?.ok === false
        ? { kind: 'invalid', title: 'Draft has compiler errors', detail: 'Open Advanced source to review the highlighted diagnostics.' }
        : { kind: 'draft', title: 'Draft needs validation', detail: 'Validate the rules before saving a new immutable version.' }

  const busyLabel = {
    loading: 'Loading strategy…',
    validating: 'Validating strategy…',
    saving: 'Saving version…',
    running: 'Running backtest…'
  }[busy]

  return (
    <div className="strategy-workspace-grid">
      <aside className="strategy-library card" aria-label="Strategy templates and versions">
        <div className="card-heading-row">
          <h2 className="card-title">Choose a starting point</h2>
          <span className="count-badge">{strategies.length}</span>
        </div>
        <p className="workbench-help">Start with a proven example, then adjust it to match your idea.</p>
        <div className="strategy-library-list">
          {strategies.map(strategy => (
            <button
              key={strategy.id}
              type="button"
              className={selectedId === strategy.id ? 'active' : ''}
              aria-pressed={selectedId === strategy.id}
              onClick={() => selectStrategyVersion(strategy.id, strategy.latestVersion)}
              disabled={Boolean(busy)}
            >
              <strong>{strategy.name}</strong>
              <span>Latest saved version · v{strategy.latestVersion}</span>
            </button>
          ))}
        </div>

        {saved && versionHistory.length > 0 && (
          <label className="strategy-version-history">
            <span>Version history</span>
            <select
              value={saved.version}
              onChange={event => selectStrategyVersion(saved.id, Number(event.target.value))}
              disabled={Boolean(busy)}
            >
              {versionHistory.map(version => (
                <option key={version.version} value={version.version}>
                  v{version.version}{formatVersionDate(version.createdAt) ? ` · ${formatVersionDate(version.createdAt)}` : ''}
                </option>
              ))}
            </select>
          </label>
        )}
      </aside>

      <section className="strategy-editor card" aria-labelledby="strategy-editor-title">
        <div className="strategy-editor-heading">
          <div>
            <p className="card-title">Configure</p>
            <h2 id="strategy-editor-title">{metadata.name || 'Strategy setup'}</h2>
          </div>
          <span className="language-badge">{saved ? `Saved v${saved.version}` : 'New draft'}</span>
        </div>

        <section className="strategy-configure-intro" aria-label="Plain-language strategy rules">
          <p className="workbench-help">
            Describe the idea in plain language, adjust its controls, and choose the data it should be tested against.
          </p>
          <div className="metadata-fields">
            <label>
              <span>Strategy name</span>
              <input value={metadata.name} onChange={event => editMetadata('name', event.target.value)} disabled={Boolean(busy)} />
            </label>
            <label className="metadata-wide">
              <span>How it works</span>
              <textarea
                rows="3"
                value={metadata.summary}
                onChange={event => editMetadata('summary', event.target.value)}
                placeholder="Explain the entry and exit rules in everyday language."
                disabled={Boolean(busy)}
              />
            </label>
            <label className="metadata-wide">
              <span>Research note</span>
              <textarea
                rows="2"
                value={metadata.description}
                onChange={event => editMetadata('description', event.target.value)}
                placeholder="What question is this strategy meant to answer?"
                disabled={Boolean(busy)}
              />
            </label>
          </div>
        </section>

        <section className="strategy-parameters" aria-labelledby="strategy-parameters-title">
          <h3 id="strategy-parameters-title">Adjust the strategy</h3>
          {parameterEntries.length > 0 ? (
            <>
              <div>
                {parameterEntries.map(([name, definition]) => (
                  <label key={name}>
                    <span>{humanizeIdentifier(name)}</span>
                    {definition.type === 'boolean' ? (
                      <select
                        value={String(parameters[name])}
                        onChange={event => setParameters(previous => ({ ...previous, [name]: event.target.value }))}
                        disabled={Boolean(busy)}
                      >
                        <option value="true">Enabled</option>
                        <option value="false">Disabled</option>
                      </select>
                    ) : (
                      <input
                        type="number"
                        value={parameters[name] ?? definition.default}
                        min={definition.minimum}
                        max={definition.maximum}
                        step={definition.type === 'integer' ? 1 : 'any'}
                        onChange={event => setParameters(previous => ({ ...previous, [name]: event.target.value }))}
                        disabled={Boolean(busy)}
                      />
                    )}
                    <small>
                      Default {String(definition.default)}
                      {definition.minimum != null ? ` · min ${definition.minimum}` : ''}
                      {definition.maximum != null ? ` · max ${definition.maximum}` : ''}
                    </small>
                  </label>
                ))}
              </div>
              {!compilation && hasUnsavedDraft && (
                <p className="workbench-help">Validate after source changes to refresh these parameter controls.</p>
              )}
            </>
          ) : (
            <p className="workbench-help">This strategy has no adjustable parameters.</p>
          )}
        </section>

        <section ref={runSettingsRef} className="run-settings" aria-labelledby="run-settings-title" tabIndex="-1">
          <h3 id="run-settings-title">Choose data and starting cash</h3>
          <p className="workbench-help">A ready dataset keeps every run reproducible.</p>
          <div>
            <label className="run-dataset-select">
              <span>Dataset</span>
              <select
                ref={datasetSelectRef}
                value={datasetId}
                disabled={Boolean(busy)}
                onChange={event => {
                  const nextDatasetId = event.target.value
                  const nextDataset = datasets.find(item => item.id === nextDatasetId)
                  setDatasetId(nextDatasetId)
                  setError(null)
                  setNotice(null)
                  if (isExactSavedSource) {
                    navigate({
                      page: 'strategies',
                      strategyId: saved.id,
                      version: saved.version,
                      datasetId: nextDatasetId || undefined,
                      snapshotId: nextDataset?.currentSnapshot?.id,
                      fromRun: originatingRunId || undefined,
                      workflowStep: route.workflowStep
                    })
                  }
                }}
              >
                <option value="">Choose a dataset</option>
                {datasets.map(item => (
                  <option key={item.id} value={item.id} disabled={!item.currentSnapshot?.id}>
                    [{sourceBadgeLabel(item.provider.kind)}] {item.name} · {item.symbol} {item.timeframe}
                    {!item.currentSnapshot?.id ? ' · not ready' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Starting cash</span>
              <input
                type="number"
                min="100"
                value={runForm.startingCash}
                onChange={event => setRunForm(previous => ({ ...previous, startingCash: event.target.value }))}
                disabled={Boolean(busy)}
              />
            </label>
          </div>
          {selectedDataset?.currentSnapshot?.id ? (
            <DatasetIdentity dataset={selectedDataset} compact />
          ) : (
            <div className="inline-notice">Choose a ready dataset, or add one from the Datasets screen.</div>
          )}
        </section>

        <section className="strategy-review-action" aria-labelledby="strategy-next-step-title">
          <p className="card-title">Next step</p>
          <div className={`strategy-source-status strategy-source-status-${sourceStatus.kind}`} aria-live="polite">
            <strong id="strategy-next-step-title">{sourceStatus.title}</strong>
            <span>{sourceStatus.detail}</span>
          </div>
          <div className="strategy-actions strategy-primary-actions">
            <button
              type="button"
              className="primary"
              onClick={performPrimaryAction}
              disabled={primaryDisabled}
            >
              {busyLabel || workflowAction.label}
            </button>
          </div>
          <p className="workbench-help">{workflowAction.description}</p>
          {actionBlocker && <div className="inline-notice" role="status">{actionBlocker}</div>}
        </section>

        <div className="strategy-actions strategy-secondary-actions">
          {saved && (
            <button type="button" onClick={duplicateSelectedStrategy} disabled={Boolean(busy)}>
              Duplicate as new strategy
            </button>
          )}
          {hasUnsavedDraft && saved && (
            <button type="button" onClick={discardDraft} disabled={Boolean(busy)}>
              Discard draft changes
            </button>
          )}
          <button
            type="button"
            className="dataset-manage-link"
            onClick={() => navigate({ page: 'datasets', ...(selectedDataset ? { datasetId: selectedDataset.id } : {}) })}
            disabled={Boolean(busy)}
          >
            {selectedDataset ? 'View dataset details' : 'Add data'}
          </button>
          {originatingRunId && (
            <button type="button" onClick={() => navigate({ page: 'runs', runId: originatingRunId })} disabled={Boolean(busy)}>
              Back to originating run
            </button>
          )}
        </div>

        {busy && <div className="inline-notice" aria-live="polite">{busyLabel}</div>}
        {error && <div className="error-message" role="alert">{error}</div>}
        {notice && <div className="success-banner" aria-live="polite">{notice}</div>}

        <details
          className="code-panel"
          open={advancedOpen}
          onToggle={event => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary>Advanced source and compiler details</summary>
          <div className="advanced-source-content">
            <p className="dsl-safety-note">
              This restricted trading language is not Python or JavaScript. It cannot access imports, networks, files, processes, clocks, or arbitrary code.
            </p>
            <textarea
              ref={sourceEditorRef}
              className="strategy-code-editor"
              aria-label="Exact strategy source"
              value={source}
              onChange={event => editSource(event.target.value)}
              spellCheck="false"
              disabled={Boolean(busy)}
            />

            {compilation && (
              <section className={`compilation-panel ${compilation.ok ? 'valid' : 'invalid'}`} aria-label="Compilation result">
                <div>
                  <strong>{compilation.ok ? 'Valid strategy' : 'Compilation failed'}</strong>
                  <span>
                    {compilation.ok
                      ? `${compilation.language} v${compilation.languageVersion}`
                      : `${compilation.diagnostics?.length || 0} diagnostic(s)`}
                  </span>
                </div>
                {compilation.sourceHash && <code>source {compilation.sourceHash}</code>}
                {compilation.astHash && <code>AST {compilation.astHash}</code>}
                {compilation.diagnostics?.length > 0 && (
                  <ol className="diagnostics-list">
                    {compilation.diagnostics.map((item, index) => (
                      <li key={`${item.code}-${item.line}-${item.column}-${index}`}>
                        <button
                          type="button"
                          className="diagnostic-focus-button"
                          onClick={() => focusDiagnostic(item)}
                        >
                          <code>{item.code}</code>
                          <strong>Line {item.line}, column {item.column}</strong>
                          <span>{item.message}</span>
                          {item.hint && <small>{item.hint}</small>}
                        </button>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            )}
          </div>
        </details>
      </section>
    </div>
  )
}

export default StrategyEditor
