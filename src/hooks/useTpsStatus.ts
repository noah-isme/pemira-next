import { useCallback, useEffect, useRef, useState } from 'react'
import { PHONE_POLL } from '../config/polling'
import { VoteOutcomePendingError } from '../services/onlineVoting'
import { fetchVisit, type TpsStatus } from '../services/tpsVoting'
import { createPoller, type Poller } from '../utils/poller'
import { createServerClock } from '../utils/serverClock'

/** Loads the state once (again only after a failure). */
export const loadOnce = (): null => null

/** While a check-in waits for an operator: quick at first, then calmer; nothing in any other state. */
export const whilePending = ({ server_now, voter, checkin }: TpsStatus): number | null => {
  if (voter.has_voted || checkin?.status !== 'PENDING') return null
  const age = Date.parse(server_now) - Date.parse(checkin.created_at)
  return age < PHONE_POLL.fastForMs ? PHONE_POLL.fastMs : PHONE_POLL.slowMs
}

/**
 * The voter's visit as the server knows it. `nextMs` must be a stable function. What was last received stays while
 * the connection is gone (`disconnected`), or while the server is still deciding a vote that was sent (`deciding`);
 * nothing is kept outside the page.
 */
export function useTpsStatus(nextMs: (status: TpsStatus) => number | null, enabled = true) {
  const [clock] = useState(createServerClock)
  const [status, setStatus] = useState<TpsStatus | null>(null)
  const [error, setError] = useState<unknown>(null)
  const poller = useRef<Poller<TpsStatus> | null>(null)

  useEffect(() => {
    if (!enabled) return
    const p = createPoller<TpsStatus>({
      run: fetchVisit,
      nextMs,
      onResult: (next) => {
        clock.sync(next.server_now)
        setStatus(next)
        setError(null)
      },
      onFailure: setError,
      baseMs: PHONE_POLL.fastMs,
      maxBackoffMs: PHONE_POLL.maxBackoffMs,
      hiddenMs: null,
    })
    poller.current = p
    p.start()
    return () => {
      poller.current = null
      p.stop()
    }
  }, [clock, enabled, nextMs])

  const refresh = useCallback(async () => poller.current?.refresh(), [])
  const deciding = error instanceof VoteOutcomePendingError
  return { status, disconnected: error !== null && !deciding, deciding, clock, refresh }
}

/** Whole seconds until `until` by the server's clock, never below 0; null when there is nothing to count. */
export function useCountdown(until: string | null | undefined, now: () => number): number | null {
  const [left, setLeft] = useState<number | null>(null)
  useEffect(() => {
    const update = () => {
      const ms = until ? Date.parse(until) - now() : NaN
      setLeft(Number.isNaN(ms) ? null : Math.max(0, Math.ceil(ms / 1000)))
    }
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [until, now])
  return left
}

export const formatCountdown = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
