import { useCallback, useEffect, useRef, useState } from 'react'
import { PANEL_POLL } from '../config/polling'
import { fetchCheckin } from '../services/tpsPanel'
import type { CheckinItem, StationRef } from '../types/tpsPanel'
import { createPoller, type Poller } from '../utils/poller'

const whileOpen = ({ status }: CheckinItem): number | null => (status === 'PENDING' || status === 'APPROVED' ? PANEL_POLL.idleMs : null)

/** One check-in from the server; asked again at a calm pace while it is open. */
export function useCheckin({ electionId, tpsId }: StationRef, id: number) {
  const [item, setItem] = useState<CheckinItem | null>(null)
  const [error, setError] = useState<unknown>(null)
  const poller = useRef<Poller<CheckinItem> | null>(null)

  useEffect(() => {
    const p = createPoller<CheckinItem>({
      run: (signal) => fetchCheckin({ electionId, tpsId }, id, signal),
      onResult: (next) => {
        setItem(next)
        setError(null)
      },
      onFailure: setError,
      nextMs: whileOpen,
      baseMs: PANEL_POLL.busyMs,
      maxBackoffMs: PANEL_POLL.maxBackoffMs,
      hiddenMs: null,
    })
    poller.current = p
    p.start()
    return () => {
      poller.current = null
      p.stop()
    }
  }, [electionId, tpsId, id])

  const refresh = useCallback(async () => poller.current?.refresh(), [])
  return { item, error, refresh }
}
