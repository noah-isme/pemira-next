import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { archiveAdminCandidate, createAdminCandidate, deleteAdminCandidate, fetchAdminCandidates, updateAdminCandidate } from '../services/adminCandidates'
import { useAdminAuth } from './useAdminAuth'
import { useActiveElection } from './useActiveElection'
import type { CandidateAdmin } from '../types/candidateAdmin'

const generateId = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 9)}`

const defaultCandidate: CandidateAdmin = {
  id: '',
  number: 0,
  name: '',
  faculty: '',
  programStudi: '',
  angkatan: '',
  status: 'DRAFT',
  photoUrl: '',
  photoMediaId: null,
  tagline: '',
  shortBio: '',
  longBio: '',
  visionTitle: '',
  visionDescription: '',
  missions: [],
  programs: [],
  media: [],
  campaignVideo: '',
}

const CandidateAdminContext = createContext<{
  candidates: CandidateAdmin[]
  getCandidateById: (id: string) => CandidateAdmin | undefined
  addCandidate: (payload: CandidateAdmin) => Promise<CandidateAdmin>
  updateCandidate: (id: string, payload: Partial<CandidateAdmin>) => Promise<CandidateAdmin>
  deleteCandidate: (id: string) => Promise<void>
  archiveCandidate: (id: string) => Promise<void>
  createEmptyCandidate: () => CandidateAdmin
  isNumberAvailable: (number: number, excludeId?: string) => boolean
  refresh: () => Promise<void>
  loading: boolean
  error?: string
} | null>(null)

export const CandidateAdminProvider = ({ children }: { children: ReactNode }) => {
  const { isAdmin } = useAdminAuth()
  const { activeElectionId } = useActiveElection()
  const [candidates, setCandidates] = useState<CandidateAdmin[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const refresh = useCallback(async () => {
    if (!isAdmin || !activeElectionId) return
    setLoading(true)
    setError(undefined)
    try {
      const items = await fetchAdminCandidates(activeElectionId)
      setCandidates(items)
    } catch (err) {
      console.error('Failed to fetch candidates', err)
      setError((err as { message?: string })?.message ?? 'Gagal memuat kandidat')
    } finally {
      setLoading(false)
    }
  }, [activeElectionId, isAdmin])

  useEffect(() => {
    setCandidates([])
  }, [isAdmin, activeElectionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const getCandidateById = useCallback((id: string) => candidates.find((candidate) => candidate.id === id), [candidates])

  const createEmptyCandidate = useCallback(() => ({ ...defaultCandidate, id: generateId('cand') }), [])

  const addCandidate = useCallback(
    async (payload: CandidateAdmin) => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk menambah kandidat')
      const created = await createAdminCandidate(payload, activeElectionId)
      setCandidates((prev) => [created, ...prev])
      return created
    },
    [activeElectionId, isAdmin],
  )

  const updateCandidate = useCallback(
    async (id: string, payload: Partial<CandidateAdmin>) => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk memperbarui kandidat')
      if (!activeElectionId) throw new Error('Election ID tidak tersedia')
      const updated = await updateAdminCandidate(id, payload, activeElectionId)
      setCandidates((prev) => prev.map((candidate) => (candidate.id === id ? updated : candidate)))
      return updated
    },
    [activeElectionId, isAdmin],
  )

  const deleteCandidate = useCallback(
    async (id: string) => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk menghapus kandidat')
      if (!activeElectionId) throw new Error('Election ID tidak tersedia')
      await deleteAdminCandidate(id, activeElectionId)
      setCandidates((prev) => prev.filter((candidate) => candidate.id !== id))
    },
    [activeElectionId, isAdmin],
  )

  const archiveCandidate = useCallback(
    async (id: string) => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk mengarsipkan kandidat')
      if (!activeElectionId) throw new Error('Election ID tidak tersedia')
      const updated = await archiveAdminCandidate(id, activeElectionId)
      setCandidates((prev) => prev.map((candidate) => (candidate.id === id ? updated : candidate)))
    },
    [activeElectionId, isAdmin],
  )

  const isNumberAvailable = useCallback(
    (number: number, excludeId?: string) => {
      return !candidates.some((candidate) => candidate.number === number && candidate.id !== excludeId)
    },
    [candidates],
  )

  const value = useMemo(
    () => ({
      candidates,
      getCandidateById,
      addCandidate,
      updateCandidate,
      archiveCandidate,
      createEmptyCandidate,
      isNumberAvailable,
      refresh,
      loading,
      error,
      deleteCandidate,
    }),
    [archiveCandidate, candidates, createEmptyCandidate, error, getCandidateById, isNumberAvailable, loading, refresh, updateCandidate, addCandidate, deleteCandidate],
  )

  return <CandidateAdminContext.Provider value={value}>{children}</CandidateAdminContext.Provider>
}

export const useCandidateAdminStore = () => {
  const context = useContext(CandidateAdminContext)
  if (!context) {
    throw new Error('useCandidateAdminStore must be used within CandidateAdminProvider')
  }
  return context
}
