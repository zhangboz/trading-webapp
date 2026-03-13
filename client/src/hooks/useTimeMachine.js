import { useState, useEffect, useCallback, useRef } from 'react'
import { priceCache } from '../db'

const STORAGE_KEY = 'timemachine_state'

// Default: 1 year ago
const DEFAULT_START_DATE = () => {
  const d = new Date()
  d.setFullYear(d.getFullYear() - 1)
  return d.toISOString()
}

// Get today's date (end of simulation)
const TODAY = new Date().toISOString().split('T')[0]

/**
 * TimeMachine hook - manages simulation clock and playback
 * 
 * State is persisted in SessionStorage (survives refresh, cleared on tab close)
 */
export function useTimeMachine(options = {}) {
  const {
    watchedSymbols = [],
    endDate = TODAY,
    onTick,
    onPriceUpdate,
    onGoToDate
  } = options

  // Load initial state from SessionStorage
  const loadState = () => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY)
      if (saved) {
        return JSON.parse(saved)
      }
    } catch (e) {
      console.error('Failed to load TimeMachine state:', e)
    }
    return {
      mode: 'live',
      currentTime: new Date().toISOString(),
      speed: 1,
      speedUnit: 'day',
      isPlaying: false
    }
  }

  const [state, setState] = useState(loadState)
  const playbackRef = useRef(null)
  const tickCountRef = useRef(0)

  // Persist state to SessionStorage
  useEffect(() => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  }, [state])

  // Playback loop
  useEffect(() => {
    if (!state.isPlaying || state.mode === 'live') {
      if (playbackRef.current) {
        clearInterval(playbackRef.current)
        playbackRef.current = null
      }
      return
    }

    // Calculate tick interval based on speed
    const tickInterval = Math.max(50, 1000 / state.speed)

    playbackRef.current = setInterval(async () => {
      tickCountRef.current++

      // Advance time
      const newTime = advanceTime(state.currentTime, state.speedUnit, 1)
      const newDate = new Date(newTime).toISOString().split('T')[0]

      // Check if we've reached the end
      if (newDate > endDate) {
        console.log('[TimeMachine] Reached end date, stopping')
        setState(prev => ({ ...prev, isPlaying: false }))
        return
      }

      // Update state
      setState(prev => ({ ...prev, currentTime: newTime }))

      // Fetch prices for watched symbols at new time
      for (const symbol of watchedSymbols) {
        try {
          const price = await priceCache.getLatestPrice(symbol, newDate)
          if (price && onPriceUpdate) {
            onPriceUpdate(symbol, price)
          }
        } catch (err) {
          console.error(`[TimeMachine] Failed to get price for ${symbol}:`, err)
        }
      }

      // Call tick callback
      if (onTick) {
        onTick(newTime)
      }
    }, tickInterval)

    return () => {
      if (playbackRef.current) {
        clearInterval(playbackRef.current)
        playbackRef.current = null
      }
    }
  }, [state.isPlaying, state.mode, state.speed, state.speedUnit, state.currentTime, endDate, watchedSymbols, onTick, onPriceUpdate])

  // Advance time by one unit
  const advanceTime = (currentTime, unit, amount) => {
    const date = new Date(currentTime)
    switch (unit) {
      case 'second':
        date.setSeconds(date.getSeconds() + amount)
        break
      case 'minute':
        date.setMinutes(date.getMinutes() + amount)
        break
      case 'hour':
        date.setHours(date.getHours() + amount)
        break
      case 'day':
        date.setDate(date.getDate() + amount)
        break
      case 'week':
        date.setDate(date.getDate() + (7 * amount))
        break
      case 'month':
        date.setMonth(date.getMonth() + amount)
        break
      default:
        date.setDate(date.getDate() + amount)
    }
    return date.toISOString()
  }

  // Controls
  const play = useCallback(() => {
    if (state.mode === 'live') {
      console.warn('[TimeMachine] Cannot play in live mode')
      return
    }
    setState(prev => ({ ...prev, isPlaying: true }))
  }, [state.mode])

  const pause = useCallback(() => {
    setState(prev => ({ ...prev, isPlaying: false }))
  }, [])

  const toggle = useCallback(() => {
    if (state.isPlaying) {
      pause()
    } else {
      play()
    }
  }, [state.isPlaying, play, pause])

  const step = useCallback(async () => {
    if (state.mode === 'live') return
    
    const newTime = advanceTime(state.currentTime, state.speedUnit, 1)
    const newDate = new Date(newTime).toISOString().split('T')[0]
    
    if (newDate > endDate) {
      console.log('[TimeMachine] Cannot step past end date')
      return
    }
    
    setState(prev => ({ ...prev, currentTime: newTime }))
    
    // Update prices for watched symbols
    for (const symbol of watchedSymbols) {
      try {
        const price = await priceCache.getLatestPrice(symbol, newDate)
        if (price && onPriceUpdate) {
          onPriceUpdate(symbol, price)
        }
      } catch (err) {
        console.error(`[TimeMachine] Failed to get price for ${symbol}:`, err)
      }
    }
    
    if (onTick) {
      onTick(newTime)
    }
  }, [state.mode, state.currentTime, state.speedUnit, endDate, watchedSymbols, onTick, onPriceUpdate])

  const setSpeed = useCallback((speed, unit) => {
    setState(prev => ({
      ...prev,
      speed: speed ?? prev.speed,
      speedUnit: unit ?? prev.speedUnit
    }))
  }, [])

  const setTime = useCallback((time) => {
    setState(prev => ({ ...prev, currentTime: time, isPlaying: false }))
  }, [])

  const setMode = useCallback((mode, startTime = null) => {
    setState(prev => ({
      ...prev,
      mode,
      currentTime: startTime || (mode === 'historical' ? DEFAULT_START_DATE() : new Date().toISOString()),
      isPlaying: false
    }))
  }, [])

  // Go to a specific date - trigger data fetch for all watched symbols
  const goToDate = useCallback((dateString) => {
    const datetime = new Date(dateString).toISOString()
    setState(prev => ({
      ...prev,
      mode: 'historical',
      currentTime: datetime,
      isPlaying: false
    }))
    
    // Call the callback to fetch data
    if (onGoToDate) {
      onGoToDate(dateString)
    }
  }, [onGoToDate])

  const reset = useCallback(() => {
    setState({
      mode: 'live',
      currentTime: new Date().toISOString(),
      speed: 1,
      speedUnit: 'day',
      isPlaying: false
    })
    sessionStorage.removeItem(STORAGE_KEY)
  }, [])

  return {
    // State
    mode: state.mode,
    currentTime: state.currentTime,
    speed: state.speed,
    speedUnit: state.speedUnit,
    isPlaying: state.isPlaying,
    
    // Controls
    play,
    pause,
    toggle,
    step,
    setSpeed,
    setTime,
    setMode,
    goToDate,
    reset,
    
    // Computed
    currentDate: new Date(state.currentTime).toISOString().split('T')[0],
    tickCount: tickCountRef.current
  }
}

export default useTimeMachine
