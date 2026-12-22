// @ts-nocheck -- legacy Vite SPA file with pre-existing type errors (never typechecked by `vite build`); see docs/parity/spa-host-notes.md
import { useEffect, useMemo, useRef, useState } from 'react'
import { quickActions } from '../data/adminDashboard'
import type { ActivityLogEntry, AdminOverview, CandidateVoteStat, ParticipationStats, TPSStatusSummary } from '../types/admin'
import type { CandidateAdmin } from '../types/candidateAdmin'
import { useAdminAuth } from './useAdminAuth'
import { fetchMonitoringLive, type MonitoringLiveResponse } from '../services/adminMonitoring'
import { fetchAdminCandidates } from '../services/adminCandidates'
import { fetchAdminElection, fetchAdminElectionSettings, type AdminElectionResponse, type ElectionPhase } from '../services/adminElection'
import type { ApiError } from '../utils/apiClient'
import { useActiveElection } from './useActiveElection'

type TimelinePhase = {
  label: string
  start?: string | null
  end?: string | null
}

const defaultTpsStatus: TPSStatusSummary = { total: 0, active: 0, issue: 0, closed: 0, detail: [] }

const stageLabels: Record<AdminOverview['stage'], string> = {
  pendaftaran: 'Pendaftaran',
  kampanye: 'Kampanye',
  voting_dibuka: 'Voting Dibuka',
  voting_ditutup: 'Voting Ditutup',
  rekapitulasi: 'Rekapitulasi',
}

const mapStatusToStage = (status?: string): AdminOverview['stage'] => {
  switch ((status ?? '').toUpperCase()) {
    case 'REGISTRATION':
    case 'REGISTRATION_OPEN':
    case 'DRAFT':
      return 'pendaftaran'
    case 'CAMPAIGN':
      return 'kampanye'
    case 'VOTING_OPEN':
      return 'voting_dibuka'
    case 'VOTING_CLOSED':
    case 'CLOSED':
    case 'ARCHIVED':
      return 'voting_ditutup'
    default:
      return 'kampanye'
  }
}

const formatPeriod = (start?: string | null, end?: string | null) => {
  if (!start && !end) return 'Jadwal belum diatur'
  const opts: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short' }
  const startLabel = start ? new Date(start).toLocaleDateString('id-ID', opts) : ''
  const endLabel = end ? new Date(end).toLocaleDateString('id-ID', { ...opts, year: 'numeric' }) : ''
  if (startLabel && endLabel) return `${startLabel}–${endLabel}`
  return startLabel || endLabel
}

const deriveModeLabel = (online?: boolean, tps?: boolean) => {
  if (online && tps) return 'Online + TPS'
  if (online) return 'Online'
  if (tps) return 'TPS'
  return 'Tidak aktif'
}

const mapTpsStatus = (snapshot?: MonitoringLiveResponse): TPSStatusSummary => {
  const detail =
    snapshot?.tps_stats?.map((item) => ({
      id: item.tps_id.toString(),
      name: item.tps_name,
      voters: item.total_votes,
      status: item.pending_checkins && item.pending_checkins > 0 ? 'issue' : 'active',
    })) ?? []
  const issue = detail.filter((item) => item.status === 'issue').length
  const active = detail.filter((item) => item.status === 'active').length

  return {
    total: detail.length,
    active,
    issue,
    closed: Math.max(0, detail.length - active - issue),
    detail: detail.length ? detail : defaultTpsStatus.detail,
  }
}

const mapCandidateVotes = (snapshot: MonitoringLiveResponse, candidates: CandidateAdmin[]): CandidateVoteStat[] => {
  const voteEntries = Object.entries(snapshot.candidate_votes ?? {})
  const totalVotesFromSnapshot = snapshot.total_votes || voteEntries.reduce((sum, [, value]) => sum + Number(value ?? 0), 0)

  if (!voteEntries.length) return []

  return voteEntries
    .map(([id, value], index) => {
      const numericId = Number(id)
      const votes = Number(value ?? 0)
      const candidate = candidates.find((item) => Number(item.id) === numericId)
      return {
        id: Number.isNaN(numericId) ? index + 1 : numericId,
        name: candidate?.name ?? `Kandidat ${id}`,
        votes,
        percentage: totalVotesFromSnapshot ? Number(((votes / totalVotesFromSnapshot) * 100).toFixed(1)) : 0,
      }
    })
    .sort((a, b) => b.votes - a.votes)
}

const phaseLabelMap: Record<string, string> = {
  REGISTRATION: 'Pendaftaran',
  VERIFICATION: 'Verifikasi Berkas',
  CAMPAIGN: 'Masa Kampanye',
  QUIET_PERIOD: 'Masa Tenang',
  QUIET: 'Masa Tenang',
  VOTING: 'Voting',
  RECAP: 'Rekapitulasi',
}

const buildTimelineFromPhases = (phases?: ElectionPhase[] | { phases?: ElectionPhase[] }): TimelinePhase[] => {
  const phaseArray = Array.isArray(phases) ? phases : (phases as any)?.phases ?? []
  
  if (phaseArray.length > 0) {
    return phaseArray.map(p => ({
      label: p.label || phaseLabelMap[p.key] || p.key,
      start: p.start_at,
      end: p.end_at,
    }))
  }

  // Fallback jika phases kosong
  return [
    { label: 'Pendaftaran', start: null, end: null },
    { label: 'Verifikasi Berkas', start: null, end: null },
    { label: 'Masa Kampanye', start: null, end: null },
    { label: 'Masa Tenang', start: null, end: null },
    { label: 'Voting', start: null, end: null },
    { label: 'Rekapitulasi', start: null, end: null },
  ]
}

const buildTimelineFromElection = (election: AdminElectionResponse | null): TimelinePhase[] => {
  return [
    { label: 'Pendaftaran', start: election?.registration_start_at, end: election?.registration_end_at },
    { label: 'Verifikasi Berkas', start: election?.verification_start_at, end: election?.verification_end_at },
    { label: 'Masa Kampanye', start: election?.campaign_start_at, end: election?.campaign_end_at },
    { label: 'Masa Tenang', start: election?.quiet_start_at, end: election?.quiet_end_at },
    { label: 'Voting', start: election?.voting_start_at, end: election?.voting_end_at },
    { label: 'Rekapitulasi', start: election?.recap_start_at, end: election?.recap_end_at },
  ]
}

const buildOverview = (election: AdminElectionResponse | null, totalCandidates: number, totalVoters: number): AdminOverview => {
  const stage = mapStatusToStage(election?.status)
  const period =
    stage === 'pendaftaran'
      ? formatPeriod(election?.registration_start_at, election?.registration_end_at)
      : stage === 'kampanye'
        ? formatPeriod(election?.campaign_start_at, election?.campaign_end_at)
        : stage === 'rekapitulasi'
          ? formatPeriod(election?.recap_start_at, election?.recap_end_at)
          : formatPeriod(election?.voting_start_at, election?.voting_end_at)

  return {
    stage,
    stageLabel: stageLabels[stage],
    votingPeriod: period || 'Belum ada jadwal',
    totalCandidates: totalCandidates || 0,
    totalVoters: totalVoters || 0,
    activeMode: deriveModeLabel(election?.online_enabled, election?.tps_enabled) || '-',
  }
}

export const useAdminDashboardData = () => {
  const { isAdmin } = useAdminAuth()
  const { activeElectionId, refresh: refreshActiveElection } = useActiveElection()
  const candidateCacheRef = useRef<Map<number, CandidateAdmin[]>>(new Map())
  const [overview, setOverview] = useState<AdminOverview>({
    stage: 'pendaftaran',
    stageLabel: 'Pendaftaran',
    votingPeriod: 'Memuat...',
    totalCandidates: 0,
    totalVoters: 0,
    activeMode: '-',
  })
  const [participation, setParticipation] = useState<ParticipationStats>({ totalVoters: 0, voted: 0, notVoted: 0 })
  const [tpsStatus, setTpsStatus] = useState<TPSStatusSummary>(defaultTpsStatus)
  const [logs, setLogs] = useState<ActivityLogEntry[]>([])
  const [votes, setVotes] = useState<CandidateVoteStat[]>([])
  const [lastSync, setLastSync] = useState('—')
  const [viewMode, setViewMode] = useState<'pie' | 'bar'>('bar')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [timeline, setTimeline] = useState<TimelinePhase[]>([])

  useEffect(() => {
    if (!isAdmin || !activeElectionId) return
    let mounted = true

    const loadDashboard = async () => {
      setLoading(true)
      setError(undefined)
      try {
        const targetElectionId = activeElectionId
        const loadElection = async (): Promise<AdminElectionResponse> => {
          try {
            return await fetchAdminElection(targetElectionId)
          } catch (err: any) {
            if (err?.status === 404) {
              await refreshActiveElection().catch(() => undefined)
              throw err
            }
            throw err
          }
        }

        const election = await loadElection()

        const resolveCandidates = async (id: number) => {
          const cached = candidateCacheRef.current.get(id)
          if (cached) return cached
          const fetched = await fetchAdminCandidates(id)
          candidateCacheRef.current.set(id, fetched)
          return fetched
        }

        // Fetch settings to get phases
        const settingsPromise = fetchAdminElectionSettings(targetElectionId).catch(() => null)

        const [snapshot, candidateList, settings] = await Promise.all([
          fetchMonitoringLive(targetElectionId),
          resolveCandidates(targetElectionId).catch(() => candidateCacheRef.current.get(targetElectionId) ?? []),
          settingsPromise,
        ])
        if (!mounted) return

        const totalVoters = snapshot.participation?.total_eligible ?? 0
        const voted = snapshot.participation?.total_voted ?? snapshot.total_votes ?? 0
        const mappedVotes = mapCandidateVotes(snapshot, candidateList)

        setParticipation({
          totalVoters,
          voted,
          notVoted: Math.max(0, totalVoters - voted),
        })
        setVotes(mappedVotes)
        setTpsStatus(mapTpsStatus(snapshot))
        setOverview(buildOverview(election, mappedVotes.length || candidateList.length, totalVoters))
        
        // Use phases from settings if available, otherwise fallback to election data
        if (settings?.phases) {
          setTimeline(buildTimelineFromPhases(settings.phases))
        } else {
          setTimeline(buildTimelineFromElection(election))
        }
        
        setLastSync(new Date(snapshot.timestamp ?? Date.now()).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }))
        setLogs([
          {
            id: `log-${Date.now()}`,
            time: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }),
            message: 'Data dashboard diperbarui',
            highlight: true,
          },
        ])
      } catch (err) {
        if (!mounted) return
        const apiErr = err as ApiError
        console.error('Failed to load admin dashboard data', err)
        setError(apiErr?.message ?? 'Gagal memuat data dashboard dari server')
      } finally {
        if (mounted) setLoading(false)
      }
    }

    void loadDashboard()
    const interval = window.setInterval(loadDashboard, 20000)

    return () => {
      mounted = false
      window.clearInterval(interval)
    }
  }, [activeElectionId, refreshActiveElection, isAdmin])

  const participationPercentage = useMemo(() => {
    const { voted, totalVoters } = participation
    if (!totalVoters) return 0
    return Number(((voted / totalVoters) * 100).toFixed(1))
  }, [participation])

  return {
    overview,
    participation,
    participationPercentage,
    tpsStatus,
    logs,
    votes,
    voteViewMode: viewMode,
    setVoteViewMode: setViewMode,
    actions: quickActions,
    lastSync,
    timeline,
    loading,
    error,
  }
}
