export const STRATEGY_WORKFLOW_ACTIONS = Object.freeze({
  VALIDATE: 'validate',
  SAVE: 'save',
  CHOOSE_DATASET: 'choose-dataset',
  RUN: 'run'
})

export function getStrategyWorkflowAction({
  source = '',
  compilationOk = null,
  isExactSavedSource = false,
  hasDataset = false,
  busy = ''
} = {}) {
  let action

  if (isExactSavedSource) {
    action = hasDataset
      ? {
          id: STRATEGY_WORKFLOW_ACTIONS.RUN,
          label: 'Run backtest',
          description: 'Everything is ready. Run this saved version against the selected immutable dataset.'
        }
      : {
          id: STRATEGY_WORKFLOW_ACTIONS.CHOOSE_DATASET,
          label: 'Choose dataset',
          description: 'This version is saved. Choose a ready dataset snapshot before running it.'
        }
  } else if (compilationOk === true) {
    action = {
      id: STRATEGY_WORKFLOW_ACTIONS.SAVE,
      label: 'Save version',
      description: 'Validation passed. Save this exact draft as an immutable version.'
    }
  } else {
    action = {
      id: STRATEGY_WORKFLOW_ACTIONS.VALIDATE,
      label: 'Validate strategy',
      description: compilationOk === false
        ? 'The compiler found issues. Review the highlighted source, make a correction, and validate again.'
        : 'Check the strategy rules for errors before saving an immutable version.'
    }
  }

  if (busy) {
    return {
      ...action,
      disabled: true,
      disabledReason: `Please wait while the workbench is ${busy}.`
    }
  }

  if (action.id === STRATEGY_WORKFLOW_ACTIONS.VALIDATE && !source.trim()) {
    return {
      ...action,
      disabled: true,
      disabledReason: 'Choose or duplicate a strategy before validating.'
    }
  }

  return { ...action, disabled: false, disabledReason: '' }
}

export function getSourceDiagnosticOffset(source, diagnostic = {}) {
  const lines = String(source || '').split('\n')
  const line = Math.min(Math.max(Number(diagnostic.line) || 1, 1), Math.max(lines.length, 1))
  const lineText = lines[line - 1] || ''
  const column = Math.min(Math.max(Number(diagnostic.column) || 1, 1), lineText.length + 1)

  let offset = 0
  for (let index = 0; index < line - 1; index += 1) offset += lines[index].length + 1
  return offset + column - 1
}
