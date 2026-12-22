import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { fetchAdminDpt } from '../services/adminDpt'
import { useAdminAuth } from './useAdminAuth'
import { useActiveElection } from './useActiveElection'
import type { AcademicStatus, ActivationStatus, DPTEntry, VoterStatus } from '../types/dptAdmin'

const DPTAdminContext = createContext<{
  voters: DPTEntry[]
  total: number
  page: number
  limit: number
  filters: {
    search: string
    fakultas: string
    angkatan: string
    statusSuara: VoterStatus | 'all'
    akademik: AcademicStatus | 'all'
    metode: 'all' | 'online' | 'tps'
    tipe: 'all' | 'mahasiswa' | 'dosen' | 'staf'
    electionVoterStatus: 'all' | 'PENDING' | 'VERIFIED' | 'REJECTED' | 'VOTED' | 'BLOCKED'
    aktivasi: 'all' | ActivationStatus
  }
  setFilters: React.Dispatch<React.SetStateAction<{ search: string; fakultas: string; angkatan: string; statusSuara: VoterStatus | 'all'; akademik: AcademicStatus | 'all'; metode: 'all' | 'online' | 'tps'; tipe: 'all' | 'mahasiswa' | 'dosen' | 'staf'; electionVoterStatus: 'all' | 'PENDING' | 'VERIFIED' | 'REJECTED' | 'VOTED' | 'BLOCKED'; aktivasi: 'all' | ActivationStatus }>>
  selected: Set<string>
  toggleSelect: (id: string) => void
  selectAll: (ids: string[]) => void
  clearSelection: () => void
  setPage: (page: number) => void
  refresh: () => Promise<void>
  loading: boolean
  error?: string
} | null>(null)

export const DPTAdminProvider = ({ children }: { children: ReactNode }) => {
  const { isAdmin } = useAdminAuth()
  const { activeElectionId } = useActiveElection()
  const [voters, setVoters] = useState<DPTEntry[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const limit = 20
  const [filters, setFilters] = useState({
    search: '',
    fakultas: 'all',
    angkatan: 'all',
    statusSuara: 'all' as VoterStatus | 'all',
    akademik: 'all' as AcademicStatus | 'all',
    metode: 'all' as 'all' | 'online' | 'tps',
    tipe: 'all' as 'all' | 'mahasiswa' | 'dosen' | 'staf',
    electionVoterStatus: 'all' as 'all' | 'PENDING' | 'VERIFIED' | 'REJECTED' | 'VOTED' | 'BLOCKED',
    aktivasi: 'all' as 'all' | ActivationStatus,
  })
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const refresh = useCallback(async () => {
    if (!isAdmin || !activeElectionId) return
    setLoading(true)
    setError(undefined)
    try {
      const params = new URLSearchParams()
      if (filters.fakultas !== 'all') params.append('faculty', filters.fakultas)
      if (filters.angkatan !== 'all') params.append('cohort_year', filters.angkatan)
      if (filters.statusSuara !== 'all') params.append('has_voted', filters.statusSuara === 'sudah' ? 'true' : 'false')
      if (filters.search) params.append('search', filters.search)
      if (filters.tipe !== 'all') {
        const voterTypeMap = { mahasiswa: 'STUDENT', dosen: 'LECTURER', staf: 'STAFF' }
        params.append('voter_type', voterTypeMap[filters.tipe])
      }
      if (filters.electionVoterStatus !== 'all') {
        params.append('status', filters.electionVoterStatus)
      }
      if (filters.metode !== 'all') {
        params.append('voting_method', filters.metode === 'tps' ? 'TPS' : 'ONLINE')
      }
      if (filters.aktivasi !== 'all') params.append('activation_status', filters.aktivasi)
      params.append('page', page.toString())
      params.append('limit', limit.toString())

      const { items, total: totalItems } = await fetchAdminDpt(params, activeElectionId)
      setVoters(items)
      setTotal(totalItems)
    } catch (err) {
      console.error('Failed to load DPT', err)
      setError((err as { message?: string })?.message ?? 'Gagal memuat DPT')
    } finally {
      setLoading(false)
    }
  }, [activeElectionId, filters, limit, page, isAdmin])

  useEffect(() => {
    if (!isAdmin) {
      setVoters([])
      return
    }
    void refresh()
  }, [activeElectionId, refresh, isAdmin])

  useEffect(() => {
    setPage(1)
  }, [filters.fakultas, filters.angkatan, filters.search, filters.statusSuara, filters.akademik, filters.metode, filters.tipe, filters.electionVoterStatus, filters.aktivasi, activeElectionId])

  const toggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const selectAll = useCallback((ids: string[]) => {
    setSelected(new Set(ids))
  }, [])

  const clearSelection = useCallback(() => setSelected(new Set()), [])

  const value = useMemo(
    () => ({
      voters,
      total,
      page,
      limit,
      filters,
      setFilters,
      selected,
      toggleSelect,
      selectAll,
      clearSelection,
      setPage,
      refresh,
      loading,
      error,
    }),
    [
      clearSelection,
      error,
      filters,
      limit,
      loading,
      page,
      refresh,
      selectAll,
      selected,
      setPage,
      toggleSelect,
      total,
      voters,
    ],
  )

  return <DPTAdminContext.Provider value={value}>{children}</DPTAdminContext.Provider>
}

export const useDPTAdminStore = () => {
  const context = useContext(DPTAdminContext)
  if (!context) throw new Error('useDPTAdminStore must be used within DPTAdminProvider')
  return context
}
