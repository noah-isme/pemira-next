import { useCallback, useEffect, useRef, useState } from 'react'
import { PANEL_POLL } from '../config/polling'
import { fetchCheckins, fetchPanelDashboard, fetchPanelTimeline } from '../services/tpsPanel'
import type { CheckinItem, CheckinPage, CheckinSummary, PanelDashboard, StationRef, TimelinePoint } from '../types/tpsPanel'
import { isApiError } from '../utils/apiClient'
import { createPoller, type Poller } from '../utils/poller'
import { createServerClock } from '../utils/serverClock'
import { useCheckinActions } from './useCheckinActions'

const LAST_VISITS = 5
const states = ['pending', 'approved', 'used', 'rejected', 'expired', 'cancelled'] as const

/**
 * One station as the server knows it: the queue of open check-ins, polled; the overview, loaded now and then.
 * Every id, state and time in here came from the server (docs/tps-flow.md 6.2).
 */
export function useTPSPanelStore({ electionId, tpsId }: StationRef) {
  const [clock] = useState(createServerClock)
  const [page, setPage] = useState<CheckinPage | null>(null)
  const [visits, setVisits] = useState<CheckinItem[]>([])
  const [dashboard, setDashboard] = useState<PanelDashboard | null>(null)
  const [timeline, setTimeline] = useState<TimelinePoint[]>([])
  const [failures, setFailures] = useState(0)
  const [refusal, setRefusal] = useState<unknown>(null)
  const poller = useRef<Poller<CheckinPage> | null>(null)

  useEffect(() => {
    const station = { electionId, tpsId }
    const leaving = new AbortController()
    let activeAt = performance.now()
    let last: CheckinSummary | null = null

    const p = createPoller<CheckinPage>({
      run: (signal) => fetchCheckins(station, { status: 'OPEN' }, signal),
      onResult: (next) => {
        clock.sync(next.server_now)
        setPage(next)
        setFailures(0)
        setRefusal(null)
        const { summary } = next
        const before = last
        last = summary
        if (before && states.some((state) => before[state] !== summary[state])) activeAt = performance.now()
        if (before?.used === summary.used) return
        fetchCheckins(station, { status: 'USED', limit: LAST_VISITS }, leaving.signal)
          .then((used) => setVisits(used.items))
          .catch(() => {
            if (last) last = { ...last, used: NaN } // asked again with the next poll
          })
      },
      nextMs: ({ items }) => (items.length > 0 || performance.now() - activeAt < PANEL_POLL.activityWindowMs ? PANEL_POLL.busyMs : PANEL_POLL.idleMs),
      onFailure: (error, consecutive) => {
        setFailures(consecutive)
        if (isApiError(error) && (error.status === 403 || error.status === 404)) setRefusal(error)
      },
      baseMs: PANEL_POLL.busyMs,
      maxBackoffMs: PANEL_POLL.maxBackoffMs,
      hiddenMs: PANEL_POLL.hiddenMs,
    })
    poller.current = p
    p.start()

    const loadOverview = () => {
      fetchPanelDashboard(station, leaving.signal).then(setDashboard, () => {})
      fetchPanelTimeline(station, leaving.signal).then(setTimeline, () => {})
    }
    loadOverview()
    const overview = setInterval(() => {
      if (!document.hidden) loadOverview()
    }, PANEL_POLL.overviewMs)

    return () => {
      poller.current = null
      p.stop()
      clearInterval(overview)
      leaving.abort()
    }
  }, [clock, electionId, tpsId])

  const refresh = useCallback(async () => poller.current?.refresh(), [])
  const actions = useCheckinActions({ electionId, tpsId }, refresh)

  return {
    queue: page?.items ?? null,
    summary: page?.summary ?? dashboard?.summary ?? null,
    lastSyncAt: page?.server_now ?? null,
    visits,
    dashboard,
    timeline,
    offline: failures >= PANEL_POLL.offlineAfterFailures,
    refusal,
    clock,
    refresh,
    actions,
  }
}

export type TPSPanelStore = ReturnType<typeof useTPSPanelStore>
