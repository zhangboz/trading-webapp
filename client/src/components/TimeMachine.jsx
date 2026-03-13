import { useState, useEffect } from 'react'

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
  prefetchProgress
}) {
  const [selectedDate, setSelectedDate] = useState('')

  // Initialize selectedDate from currentTime on mount
  useEffect(() => {
    if (currentTime && !selectedDate) {
      const d = new Date(currentTime)
      setSelectedDate(d.toISOString().slice(0, 16)) // datetime-local format
    }
  }, [currentTime])

  const handlePresentClick = () => {
    onSetMode('live')
  }

  const handleDateChange = (e) => {
    setSelectedDate(e.target.value)
  }

  const handleGoToDate = () => {
    if (selectedDate && onGoToDate) {
      onGoToDate(selectedDate)
    }
  }

  const handleSpeedValueChange = (e) => {
    onSetSpeed(parseInt(e.target.value), speedUnit)
  }

  const handleSpeedUnitChange = (e) => {
    onSetSpeed(speed, e.target.value)
  }

  const handlePlayPause = () => {
    if (isPlaying) {
      onPause()
    } else {
      onPlay()
    }
  }

  const formatDateTime = (isoString) => {
    const date = new Date(isoString)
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

  return (
    <div className="time-machine">
      <div className="time-machine-header">
        <span className="time-machine-icon">⏰</span>
        <span className="time-machine-title">TIME MACHINE</span>
        <span className={`mode-badge ${mode}`}>
          {mode === 'live' ? '🔴 LIVE' : '📜 HISTORICAL'}
        </span>
      </div>

      <div className="time-display">
        <div className="current-time">{formatDateTime(currentTime)}</div>
        {mode === 'historical' && !isPlaying && (
          <div className="paused-indicator">⏸️ PAUSED</div>
        )}
        {mode === 'historical' && isPlaying && (
          <div className="playing-indicator">▶️ PLAYING</div>
        )}
      </div>

      {/* Prefetch progress indicator */}
      {prefetchProgress && (
        <div className="prefetch-progress">
          <div className="prefetch-bar">
            <div 
              className="prefetch-fill" 
              style={{ width: `${(prefetchProgress.completed / prefetchProgress.total) * 100}%` }}
            />
          </div>
          <div className="prefetch-text">
            📥 Loading {prefetchProgress.current}... ({prefetchProgress.completed}/{prefetchProgress.total})
          </div>
        </div>
      )}

      <div className="time-controls">
        <div className="mode-controls">
          <button 
            className={`mode-btn ${mode === 'live' ? 'active' : ''}`}
            onClick={handlePresentClick}
          >
            📍 Present
          </button>
          
          <div className="date-picker-group">
            <input
              type="datetime-local"
              value={selectedDate}
              onChange={handleDateChange}
              className="date-picker"
            />
            <button 
              className="go-btn"
              onClick={handleGoToDate}
              disabled={!selectedDate || prefetchProgress}
            >
              Go
            </button>
          </div>
        </div>

        {mode === 'historical' && (
          <>
            <div className="speed-controls">
              <label>Speed:</label>
              <input
                type="number"
                min="1"
                max="100"
                value={speed}
                onChange={handleSpeedValueChange}
                className="speed-value"
              />
              <select
                value={speedUnit}
                onChange={handleSpeedUnitChange}
                className="speed-unit"
              >
                {speedUnits.map(unit => (
                  <option key={unit} value={unit}>{unit}{speed !== 1 ? 's' : ''}</option>
                ))}
              </select>
              <span className="speed-label">per tick</span>
            </div>

            <div className="playback-controls">
              <button className={isPlaying ? 'pause-btn' : 'play-btn'} onClick={handlePlayPause}>
                {isPlaying ? '⏸️ Pause' : '▶️ Play'}
              </button>
              <button className="tick-btn" onClick={onStep} disabled={isPlaying}>
                ⏭️ Step
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default TimeMachine
