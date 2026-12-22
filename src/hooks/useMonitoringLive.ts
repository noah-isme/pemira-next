// @ts-nocheck -- legacy Vite SPA file with pre-existing type errors (never typechecked by `vite build`); see docs/parity/spa-host-notes.md
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAdminAuth } from './useAdminAuth'
import { fetchAdminCandidates } from '../services/adminCandidates'
import { fetchMonitoringLive, type MonitoringLiveResponse } from '../services/adminMonitoring'
import type { CandidateLiveStat, LiveLogEntry, LiveSummary, TPSLiveStatus } from '../types/monitoring'

const colors = ['#5b61ff', '#22ccee', '#ec4899', '#fbbf24', '#22c55e', '#a855f7']

const statusOf: Record<MonitoringLiveResponse['results_state'], Pick<LiveSummary, 'statusLabel' | 'statusType'>> = {
  NOT_AVAILABLE: { statusLabel: 'Voting belum berakhir', statusType: 'running' },
  FINALISING: { statusLabel: 'Menunggu penyegelan', statusType: 'closed' },
  UNAVAILABLE: { statusLabel: 'Hasil belum tersedia', statusType: 'closed' },
  WITHHELD: { statusLabel: 'Suara disegel', statusType: 'final' },
  PUBLISHED: { statusLabel: 'Suara disegel', statusType: 'final' },
}

const mapSnapshotToState = (snapshot: MonitoringLiveResponse, candidatesRef: CandidateLiveStat[]): { summary: LiveSummary; candidates: CandidateLiveStat[]; tps: TPSLiveStatus[] } => {
  const totalVotes = snapshot.total_votes
  const totalVoters = snapshot.participation.total_eligible || 0
  // Empty until the results are published: no zeros in the meantime.
  const published = Object.keys(snapshot.candidate_votes).length > 0
  const mappedCandidates =
    !published
      ? []
      : candidatesRef.length > 0
      ? candidatesRef.map((candidate, idx) => {
        const votes = snapshot.candidate_votes[candidate.id.toString()] ?? 0
        return {
          ...candidate,
          votes,
          percentage: totalVotes ? Number(((votes / totalVotes) * 100).toFixed(1)) : 0,
          color: candidate.color ?? colors[idx % colors.length],
        }
      })
      : Object.entries(snapshot.candidate_votes).map(([id, votes], idx) => ({
        id: Number(id),
        name: `Kandidat ${id}`,
        votes,
        percentage: totalVotes ? Number(((votes / totalVotes) * 100).toFixed(1)) : 0,
        color: colors[idx % colors.length],
      }))

  const mappedTPS: TPSLiveStatus[] = snapshot.tps_stats.map((item) => ({
    id: item.tps_id.toString(),
    name: item.tps_name,
    votes: item.total_votes,
    note: item.pending_checkins ? `${item.pending_checkins} menunggu verifikasi` : undefined,
  }))

  const tpsVotes = mappedTPS.reduce((sum, item) => sum + item.votes, 0)
  const summary: LiveSummary = {
    totalVoters,
    votesIn: totalVotes,
    onlineVotes: Math.max(0, totalVotes - tpsVotes),
    tpsVotes,
    tpsTotal: mappedTPS.length,
    lastUpdated: new Date(snapshot.timestamp).toLocaleTimeString('id-ID', { hour12: false }),
    ...statusOf[snapshot.results_state],
  }

  return { summary, candidates: mappedCandidates, tps: mappedTPS }
}

export const useMonitoringLive = () => {
  const { isAdmin } = useAdminAuth()
  const [summary, setSummary] = useState<LiveSummary>({
    totalVoters: 0,
    votesIn: 0,
    onlineVotes: 0,
    tpsVotes: 0,
    tpsTotal: 0,
    lastUpdated: '-',
    statusLabel: 'Menunggu data',
    statusType: 'idle',
  })
  const [candidates, setCandidates] = useState<CandidateLiveStat[]>([])
  const [tps, setTps] = useState<TPSLiveStatus[]>([])
  const [logs, setLogs] = useState<LiveLogEntry[]>([])
  const [chartMode, setChartMode] = useState<'bar' | 'pie'>('bar')
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const baselineCandidatesRef = useRef<CandidateLiveStat[] | null>(null)
  const logCounterRef = useRef(0)

  const nextLogId = () => {
    const id = `log-${Date.now()}-${logCounterRef.current}`
    logCounterRef.current += 1
    return id
  }

  const loadSnapshot = async () => {
    if (!isAdmin) return
    setLoading(true)
    try {
      const [snapshot, adminCandidates] = await Promise.all([
        fetchMonitoringLive(),
        (async () => {
          if (baselineCandidatesRef.current) return baselineCandidatesRef.current
          try {
            const fetched = await fetchAdminCandidates()
            const normalized = fetched.map((item, idx) => ({
              id: Number(item.id),
              name: item.name,
              votes: 0,
              percentage: 0,
              color: colors[idx % colors.length],
            }))
            baselineCandidatesRef.current = normalized
            return normalized
          } catch {
            return baselineCandidatesRef.current ?? []
          }
        })(),
      ])
      const baselineCandidates = (adminCandidates.length ? adminCandidates : baselineCandidatesRef.current) ?? candidates
      if (!baselineCandidatesRef.current && adminCandidates.length) {
        baselineCandidatesRef.current = adminCandidates
      }
      const mapped = mapSnapshotToState(snapshot, baselineCandidates.length ? baselineCandidates : candidates)
      setSummary(mapped.summary)
      setCandidates(mapped.candidates)
      setTps(mapped.tps)
      setError(undefined)
      setLogs((prev) => [
        { id: nextLogId(), timestamp: mapped.summary.lastUpdated, message: 'Snapshot diperbarui' },
        ...prev,
      ].slice(0, 200))
    } catch (err) {
      console.error('Failed to load monitoring snapshot', err)
      setError((err as { message?: string })?.message ?? 'Gagal memuat data monitoring')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!isAdmin) return
    void loadSnapshot()
    const interval = window.setInterval(loadSnapshot, 20000)
    return () => window.clearInterval(interval)
  }, [isAdmin])

  const participationPercent = useMemo(
    () => (summary.totalVoters ? Number(((summary.votesIn / summary.totalVoters) * 100).toFixed(1)) : 0),
    [summary],
  )

  return {
    summary,
    candidates,
    tps,
    logs,
    chartMode,
    setChartMode,
    participationPercent,
    refreshNow: loadSnapshot,
    loading,
    error,
  }
}
