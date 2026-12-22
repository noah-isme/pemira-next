import { BACKOFF_JITTER } from '../config/polling'
import { isApiError } from './apiClient'

export type PollerOptions<T> = {
  run: (signal: AbortSignal) => Promise<T>
  onResult: (value: T) => void
  onFailure: (error: unknown, consecutive: number) => void
  /** Milliseconds until the next run, asked after every `onResult`; null ends the polling. */
  nextMs: (value: T) => number | null
  /** The wait a first failure doubles when nothing has succeeded yet. */
  baseMs: number
  maxBackoffMs: number
  /** Interval of a hidden tab; null pauses it. */
  hiddenMs: number | null
}

export type Poller<T> = {
  start: () => void
  stop: () => void
  /** Asks now; resolves with the answer, or undefined when there was none. */
  refresh: () => Promise<T | undefined>
}

/**
 * One request at a time, again after an interval that the last answer decides. Failures back off; becoming visible
 * or online asks at once. `refresh` discards a request under way, so its result is never older than the call.
 */
export function createPoller<T>(options: PollerOptions<T>): Poller<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let current: AbortController | null = null
  let running = false
  let ended = false
  let failures = 0
  let interval = options.baseMs

  const schedule = (ms: number) => {
    clearTimeout(timer)
    if (!running) return
    if (document.hidden) {
      if (options.hiddenMs === null) return
      ms = Math.max(ms, options.hiddenMs)
    }
    timer = setTimeout(() => void ask(), ms)
  }

  const ask = async (): Promise<T | undefined> => {
    clearTimeout(timer)
    current?.abort()
    const mine = new AbortController()
    current = mine
    let value: T
    try {
      value = await options.run(mine.signal)
    } catch (error) {
      if (current !== mine) return undefined
      failures += 1
      interval = Math.min(interval * 2, options.maxBackoffMs)
      const jittered = interval * (1 - BACKOFF_JITTER + 2 * BACKOFF_JITTER * Math.random())
      const asked = isApiError(error) && error.retryAfter ? error.retryAfter * 1000 : 0
      options.onFailure(error, failures)
      schedule(Math.max(jittered, asked))
      return undefined
    }
    if (current !== mine) return undefined
    failures = 0
    options.onResult(value)
    const next = options.nextMs(value)
    ended = next === null
    interval = next ?? options.baseMs
    if (next !== null) schedule(next)
    return value
  }

  const onVisibility = () => {
    if (ended) return
    if (!document.hidden) void ask()
    else if (options.hiddenMs === null) clearTimeout(timer)
    else schedule(options.hiddenMs)
  }
  const onOnline = () => {
    if (!ended) void ask()
  }

  return {
    start() {
      running = true
      document.addEventListener('visibilitychange', onVisibility)
      window.addEventListener('online', onOnline)
      void ask()
    },
    stop() {
      running = false
      clearTimeout(timer)
      current?.abort()
      current = null
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
    },
    refresh: ask,
  }
}
