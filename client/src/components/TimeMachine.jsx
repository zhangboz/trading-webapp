import { useEffect, useId, useRef, useState } from 'react'

function toLocalDateTimeValue(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return localDate.toISOString().slice(0, 16)
}

function TimeMachine({
  mode,
  currentTime,
  speed,
  speedUnit,
  isPlaying,
  onPlay,
  onPause,
  onStep,
  onSetSpeed,
  onSetTime,
  onSetMode,
  onGoToDate,
  prefetchProgress,
  error
}) {
  const dateInputId = useId()
  const timeInputId = useId()
  const speedInputId = useId()
  const speedUnitId = useId()
  const dateInputRef = useRef(null)
  const timeInputRef = useRef(null)
  const [selectedDate, setSelectedDate] = useState('')
  const [busyAction, setBusyAction] = useState('')
  const [actionError, setActionError] = useState('')

  useEffect(() => {
    if (currentTime && !selectedDate) setSelectedDate(toLocalDateTimeValue(currentTime))
  }, [currentTime, selectedDate])

  const runAction = async (name, action, ...args) => {
    if (!action || busyAction) return
    setActionError('')
    setBusyAction(name)
    try {
      const result = await action(...args)
      if (result?.error || result?.success === false) {
        throw new Error(result.error || result.message || 'The time machine action failed.')
      }
    } catch (actionFailure) {
      setActionError(actionFailure.message || 'The time machine action failed.')
    } finally {
      setBusyAction('')
    }
  }

  const handlePresentClick = () => runAction('live', onSetMode, 'live')
  const handleSelectedDateChange = (part, event) => {
    const inputValue = event.currentTarget.value
    const [currentDate = '', currentTime = '00:00'] = selectedDate.split('T')
    const nextDate = part === 'date' ? inputValue : currentDate
    const nextTime = part === 'time' ? inputValue : currentTime

    setSelectedDate(nextDate ? `${nextDate}T${nextTime || '00:00'}` : '')
    setActionError('')
  }
  const handleGoToDate = () => {
    const [storedDate = '', storedTime = '00:00'] = selectedDate.split('T')
    const requestedDatePart = dateInputRef.current?.value || storedDate
    const requestedTimePart = timeInputRef.current?.value || storedTime || '00:00'
    const requestedDate = requestedDatePart
      ? `${requestedDatePart}T${requestedTimePart}`
      : ''
    if (!requestedDate) return
    setSelectedDate(requestedDate)
    runAction('date', onGoToDate || onSetTime, requestedDate)
  }
  const handlePlayPause = () => runAction(isPlaying ? 'pause' : 'play', isPlaying ? onPause : onPlay)

  const handleSpeedValueChange = (event) => {
    const nextSpeed = Number.parseInt(event.target.value, 10)
    if (!Number.isInteger(nextSpeed) || nextSpeed < 1 || nextSpeed > 100) return
    Promise.resolve(onSetSpeed?.(nextSpeed, speedUnit)).catch((speedError) => {
      setActionError(speedError.message || 'Could not update playback speed.')
    })
  }

  const handleSpeedUnitChange = (event) => {
    Promise.resolve(onSetSpeed?.(speed, event.target.value)).catch((speedError) => {
      setActionError(speedError.message || 'Could not update playback speed.')
    })
  }

  const formatDateTime = (isoString) => {
    const date = new Date(isoString)
    if (Number.isNaN(date.getTime())) return 'Date unavailable'
    return date.toLocaleString('en-US', {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  const speedUnits = ['second', 'minute', 'hour', 'day', 'week', 'month']
  const progressTotal = Number(prefetchProgress?.total) || 0
  const progressComplete = Math.min(Number(prefetchProgress?.completed) || 0, progressTotal)
  const progressPercent = progressTotal > 0 ? (progressComplete / progressTotal) * 100 : 0
  const controlsDisabled = Boolean(busyAction || prefetchProgress)

  return (
    <section className="time-machine" aria-labelledby="time-machine-title">
      <div className="time-machine-header">
        <span className="time-machine-icon" aria-hidden="true">T</span>
        <h2 className="time-machine-title" id="time-machine-title">Time machine</h2>
        <span className={`mode-badge ${mode}`}>
          <span className="status-dot" aria-hidden="true" />
          {mode === 'live' ? 'Live' : 'Historical'}
        </span>
      </div>

      <div className="time-display">
        <time className="current-time" dateTime={currentTime}>{formatDateTime(currentTime)}</time>
        <div className={`playback-status ${isPlaying ? 'playing' : ''}`}>
          {mode === 'live' ? 'Following the latest available data' : isPlaying ? 'Playing' : 'Paused'}
        </div>
      </div>

      {prefetchProgress && (
        <div className="prefetch-progress" aria-live="polite">
          <div
            className="prefetch-bar"
            role="progressbar"
            aria-label="Loading historical price data"
            aria-valuemin="0"
            aria-valuemax={progressTotal || 1}
            aria-valuenow={progressComplete}
          >
            <div className="prefetch-fill" style={{ width: `${progressPercent}%` }} />
          </div>
          <div className="prefetch-text">
            Loading {prefetchProgress.current || 'price history'} ({progressComplete}/{progressTotal})
          </div>
        </div>
      )}

      <div className="time-controls">
        <div className="mode-controls">
          <button
            type="button"
            className={`mode-btn ${mode === 'live' ? 'active' : ''}`}
            onClick={handlePresentClick}
            disabled={controlsDisabled || mode === 'live'}
            aria-pressed={mode === 'live'}
          >
            Present
          </button>

          <div className="date-picker-group">
            <div className="date-time-inputs" role="group" aria-label="Historical date and time">
              <label className="date-time-field" htmlFor={dateInputId}>
                <span>Date</span>
                <input
                  ref={dateInputRef}
                  id={dateInputId}
                  type="date"
                  value={selectedDate.split('T')[0] || ''}
                  onInput={(event) => handleSelectedDateChange('date', event)}
                  onChange={(event) => handleSelectedDateChange('date', event)}
                  className="date-picker historical-date-input"
                />
              </label>
              <label className="date-time-field" htmlFor={timeInputId}>
                <span>Time</span>
                <input
                  ref={timeInputRef}
                  id={timeInputId}
                  type="time"
                  step="60"
                  value={selectedDate.split('T')[1] || ''}
                  onInput={(event) => handleSelectedDateChange('time', event)}
                  onChange={(event) => handleSelectedDateChange('time', event)}
                  className="date-picker historical-time-input"
                />
              </label>
            </div>
            <button
              type="button"
              className="go-btn"
              onClick={handleGoToDate}
              disabled={!selectedDate || controlsDisabled}
            >
              {busyAction === 'date' ? 'Loading...' : 'Go to date'}
            </button>
          </div>
        </div>

        {mode === 'historical' && (
          <>
            <div className="speed-controls">
              <label htmlFor={speedInputId}>Advance</label>
              <input
                id={speedInputId}
                type="number"
                min="1"
                max="100"
                value={speed}
                onChange={handleSpeedValueChange}
                className="speed-value"
                inputMode="numeric"
              />
              <label className="sr-only" htmlFor={speedUnitId}>Time unit</label>
              <select
                id={speedUnitId}
                value={speedUnit}
                onChange={handleSpeedUnitChange}
                className="speed-unit"
              >
                {speedUnits.map((unit) => (
                  <option key={unit} value={unit}>{unit}{Number(speed) !== 1 ? 's' : ''}</option>
                ))}
              </select>
              <span className="speed-label">per step</span>
            </div>

            <div className="playback-controls">
              <button
                type="button"
                className={isPlaying ? 'pause-btn' : 'play-btn'}
                onClick={handlePlayPause}
                disabled={controlsDisabled}
              >
                {busyAction ? 'Updating...' : isPlaying ? 'Pause' : 'Play'}
              </button>
              <button
                type="button"
                className="tick-btn"
                onClick={() => runAction('step', onStep)}
                disabled={isPlaying || controlsDisabled}
              >
                {busyAction === 'step' ? 'Stepping...' : 'Step once'}
              </button>
            </div>
          </>
        )}
      </div>

      {(error || actionError) && (
        <div className="error-message compact time-machine-error" role="alert">{actionError || error}</div>
      )}
    </section>
  )
}

export default TimeMachine
