import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getQuote,
  getTimeMachineStatus,
  pauseTimeMachine,
  resumeTimeMachine,
  setTimeMachine,
  setTimeMachineSpeed,
  tickTimeMachine
} from '../services/api'

const DEFAULT_STATE = {
  mode: 'live',
  currentTime: new Date().toISOString(),
  isPaused: true,
  speed: { value: 1, unit: 'day' }
}

function normalizeStatus(payload = {}) {
  const speed = payload.speed || DEFAULT_STATE.speed
  return {
    mode: payload.mode || DEFAULT_STATE.mode,
    currentTime: payload.currentTime || payload.current_time || new Date().toISOString(),
    isPaused: payload.isPaused ?? payload.is_paused ?? true,
    speed: {
      value: Number(speed.value ?? 1),
      unit: speed.unit || 'day'
    }
  }
}

/**
 * A thin view over the server's simulation clock.
 *
 * Playback and order triggering happen on the server.  The poll only mirrors
 * that authoritative state and updates cached position prices for display.
 */
export function useTimeMachine(options = {}) {
  const { watchedSymbols = [], onTick, onPriceUpdate, onGoToDate } = options
  const [state, setState] = useState(DEFAULT_STATE)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const tickCountRef = useRef(0)
  const previousTimeRef = useRef(null)
  const callbackRef = useRef({ onTick, onPriceUpdate, onGoToDate })
  const watchedRef = useRef(watchedSymbols)

  useEffect(() => {
    callbackRef.current = { onTick, onPriceUpdate, onGoToDate }
  }, [onTick, onPriceUpdate, onGoToDate])

  useEffect(() => {
    watchedRef.current = watchedSymbols
  }, [watchedSymbols])

  const applyStatus = useCallback(async payload => {
    const next = normalizeStatus(payload)
    setState(next)
    setError(null)

    if (previousTimeRef.current !== next.currentTime) {
      previousTimeRef.current = next.currentTime
      tickCountRef.current += 1

      await Promise.all(watchedRef.current.map(async symbol => {
        const quote = await getQuote(symbol).catch(() => null)
        if (quote) callbackRef.current.onPriceUpdate?.(symbol, {
          ...quote,
          close: quote.price
        })
      }))

      callbackRef.current.onTick?.(next.currentTime)
    }

    return next
  }, [])

  const refresh = useCallback(async () => {
    try {
      return await applyStatus(await getTimeMachineStatus())
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    } finally {
      setLoading(false)
    }
  }, [applyStatus])

  useEffect(() => {
    let active = true

    const poll = async () => {
      if (!active) return
      await refresh().catch(() => {})
    }

    poll()
    const interval = setInterval(poll, 1000)
    return () => {
      active = false
      clearInterval(interval)
    }
  }, [refresh])

  const runMutation = useCallback(async mutation => {
    try {
      setError(null)
      return await applyStatus(await mutation())
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    }
  }, [applyStatus])

  const play = useCallback(() => runMutation(resumeTimeMachine), [runMutation])
  const pause = useCallback(() => runMutation(pauseTimeMachine), [runMutation])
  const step = useCallback(() => runMutation(tickTimeMachine), [runMutation])

  const setSpeed = useCallback((value, unit) => {
    const nextValue = Number(value ?? state.speed.value)
    const nextUnit = unit ?? state.speed.unit
    return runMutation(() => setTimeMachineSpeed(nextValue, nextUnit))
  }, [runMutation, state.speed])

  const setMode = useCallback((mode, startTime = null) => {
    const datetime = mode === 'historical'
      ? (startTime || new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString())
      : undefined
    return runMutation(() => setTimeMachine({ mode, datetime }))
  }, [runMutation])

  const setTime = useCallback(time => (
    runMutation(() => setTimeMachine({ mode: 'historical', datetime: new Date(time).toISOString() }))
  ), [runMutation])

  const goToDate = useCallback(async dateString => {
    const date = new Date(dateString)
    if (Number.isNaN(date.getTime())) throw new Error('Choose a valid historical date')

    const next = await runMutation(() => setTimeMachine({
      mode: 'historical',
      datetime: date.toISOString()
    }))
    await callbackRef.current.onGoToDate?.(dateString)
    return next
  }, [runMutation])

  const reset = useCallback(async () => {
    await runMutation(() => setTimeMachine({ mode: 'live' }))
    await runMutation(() => setTimeMachineSpeed(1, 'day'))
  }, [runMutation])

  return {
    mode: state.mode,
    currentTime: state.currentTime,
    speed: state.speed.value,
    speedUnit: state.speed.unit,
    isPlaying: state.mode === 'historical' && !state.isPaused,
    isPaused: state.isPaused,
    loading,
    error,
    refresh,
    play,
    pause,
    toggle: state.isPaused ? play : pause,
    step,
    setSpeed,
    setTime,
    setMode,
    goToDate,
    reset,
    currentDate: state.currentTime.slice(0, 10),
    tickCount: tickCountRef.current
  }
}

export default useTimeMachine
