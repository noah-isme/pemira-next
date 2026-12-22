import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  createAdminTps,
  fetchAdminTpsDetail,
  fetchAdminTpsList,
  fetchAdminTpsQrForPrint,
  fetchAdminTpsQrMetadata,
  deleteAdminTps,
  rotateAdminTpsQr,
  updateAdminTps,
  fetchAdminTpsOperators,
  createAdminTpsOperator,
  deleteAdminTpsOperator,
  fetchAdminTpsAllocation,
  fetchAdminTpsActivity,
} from '../services/adminTps'
import type { TPSActivitySummary, TPSAdmin, TPSAllocationSummary, TPSOperator } from '../types/tpsAdmin'
import { useAdminAuth } from './useAdminAuth'
import { useActiveElection } from './useActiveElection'

const initialForm: TPSAdmin = {
  id: '',
  kode: '',
  nama: '',
  lokasi: '',
  kapasitas: 0,
  jamBuka: '08:00',
  jamTutup: '17:00',
  picNama: '',
  picKontak: '',
  catatan: '',
  status: 'active',
  qrAktif: false,
}

const TPSAdminContext = createContext<{
  tpsList: TPSAdmin[]
  getById: (id: string) => TPSAdmin | undefined
  createEmpty: () => TPSAdmin
  saveTPS: (payload: TPSAdmin) => Promise<TPSAdmin>
  isKodeAvailable: (kode: string, excludeId?: string) => boolean
  refresh: () => Promise<void>
  loadDetail: (id: string) => Promise<TPSAdmin | undefined>
  fetchOperators: (id: string) => Promise<TPSOperator[]>
  addOperator: (id: string, payload: { username: string; password: string; name?: string; email?: string }) => Promise<TPSOperator>
  removeOperator: (id: string, userId: number) => Promise<void>
  fetchAllocation: (id: string) => Promise<TPSAllocationSummary>
  fetchActivity: (id: string) => Promise<TPSActivitySummary>
  rotateQr: (id: string) => Promise<TPSAdmin | undefined>
  deleteTPS: (id: string) => Promise<void>
  loading: boolean
  error?: string
} | null>(null)

export const TPSAdminProvider = ({ children }: { children: ReactNode }) => {
  const { isAdmin } = useAdminAuth()
  const { activeElectionId } = useActiveElection()
  const [tpsList, setTPSList] = useState<TPSAdmin[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const getById = useCallback((id: string) => tpsList.find((tps) => tps.id === id), [tpsList])

  const createEmpty = useCallback(() => ({ ...initialForm }), [])

  const refresh = useCallback(async () => {
    if (!isAdmin || !activeElectionId) return
    setLoading(true)
    setError(undefined)
    try {
      const items = await fetchAdminTpsList(activeElectionId)
      setTPSList(items)
    } catch (err) {
      console.error('Failed to load TPS', err)
      setError((err as { message?: string })?.message ?? 'Gagal memuat TPS')
    } finally {
      setLoading(false)
    }
  }, [activeElectionId, isAdmin])

  useEffect(() => {
    setTPSList([])
  }, [isAdmin, activeElectionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const saveTPS = useCallback(
    async (payload: TPSAdmin) => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk menyimpan TPS')
      const isUpdate = Boolean(payload.id && tpsList.some((tps) => tps.id === payload.id))
      let saved = isUpdate ? await updateAdminTps(payload.id, payload, activeElectionId) : await createAdminTps(payload, activeElectionId)
      if (!isUpdate && payload.status === 'inactive' && saved.status !== 'inactive') {
        saved = await updateAdminTps(saved.id, { ...saved, status: 'inactive' })
      }
      setTPSList((prev) => {
        const exists = prev.some((tps) => tps.id === saved.id)
        if (exists) return prev.map((tps) => (tps.id === saved.id ? saved : tps))
        return [saved, ...prev]
      })
      return saved
    },
    [activeElectionId, tpsList, isAdmin],
  )

  const loadDetail = useCallback(
    async (id: string) => {
      if (!isAdmin) return undefined
      if (!/^\d+$/.test(id)) {
        setError('ID TPS tidak valid')
        return undefined
      }
      setLoading(true)
      setError(undefined)
      try {
        const [detail, qrMeta] = await Promise.all([
          fetchAdminTpsDetail(id, activeElectionId),
          fetchAdminTpsQrMetadata(id).catch(() => undefined),
        ])
        const qrPayload = qrMeta?.qrAktif ? await fetchAdminTpsQrForPrint(id).catch(() => undefined) : undefined
        const merged: TPSAdmin = {
          ...detail,
          qrAktif: qrMeta?.qrAktif ?? detail.qrAktif,
          qrToken: qrMeta?.qrToken ?? detail.qrToken,
          qrCreatedAt: qrMeta?.qrCreatedAt ?? detail.qrCreatedAt,
          qrPayload: qrPayload ?? detail.qrPayload,
        }
        setTPSList((prev) => {
          const exists = prev.some((tps) => tps.id === merged.id)
          if (exists) return prev.map((tps) => (tps.id === merged.id ? merged : tps))
          return [merged, ...prev]
        })
        return merged
      } catch (err) {
        console.error('Failed to load TPS detail', err)
        setError((err as { message?: string })?.message ?? 'Gagal memuat detail TPS')
        return undefined
      } finally {
        setLoading(false)
      }
    },
    [activeElectionId, isAdmin],
  )

  const rotateQr = useCallback(
    async (id: string) => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk generate ulang QR')
      try {
        const rotated = await rotateAdminTpsQr(id)
        const payload = rotated.qrAktif ? await fetchAdminTpsQrForPrint(id).catch(() => undefined) : undefined
        setTPSList((prev) =>
          prev.map((tps) =>
            tps.id === id
              ? {
                  ...tps,
                  qrAktif: rotated.qrAktif,
                  qrToken: rotated.qrToken ?? tps.qrToken,
                  qrCreatedAt: rotated.qrCreatedAt ?? tps.qrCreatedAt,
                  qrPayload: payload ?? tps.qrPayload,
                }
              : tps,
          ),
        )
        return await loadDetail(id)
      } catch (err) {
        console.error('Failed to regenerate QR', err)
        setError((err as { message?: string })?.message ?? 'Gagal generate ulang QR')
        return undefined
      }
    },
    [loadDetail, isAdmin],
  )

  const deleteTPS = useCallback(
    async (id: string) => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk menghapus TPS')
      await deleteAdminTps(id)
      setTPSList((prev) => prev.filter((tps) => tps.id !== id))
    },
    [isAdmin],
  )

  const isKodeAvailable = useCallback(
    (kode: string, excludeId?: string) => !tpsList.some((tps) => tps.kode === kode && tps.id !== excludeId),
    [tpsList],
  )

  const fetchOperators = useCallback(
    async (id: string): Promise<TPSOperator[]> => {
      if (!isAdmin) return []
      return fetchAdminTpsOperators(id, activeElectionId)
    },
    [activeElectionId, isAdmin],
  )

  const addOperator = useCallback(
    async (id: string, payload: { username: string; password: string; name?: string; email?: string }): Promise<TPSOperator> => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk tambah operator TPS')
      const created = await createAdminTpsOperator(id, payload, activeElectionId)
      setTPSList((prev) =>
        prev.map((tps) => (tps.id === id ? { ...tps, operators: [...(tps.operators ?? []), created] } : tps)),
      )
      return created
    },
    [activeElectionId, isAdmin],
  )

  const removeOperator = useCallback(
    async (id: string, userId: number): Promise<void> => {
      if (!isAdmin) throw new Error('Admin token diperlukan untuk hapus operator TPS')
      await deleteAdminTpsOperator(id, userId, activeElectionId)
      setTPSList((prev) =>
        prev.map((tps) => (tps.id === id ? { ...tps, operators: (tps.operators ?? []).filter((op) => op.userId !== userId) } : tps)),
      )
    },
    [activeElectionId, isAdmin],
  )

  const fetchAllocation = useCallback(
    async (id: string): Promise<TPSAllocationSummary> => {
      if (!isAdmin) return { totalTpsVoters: 0, allocatedToThisTps: 0, voted: 0, notVoted: 0 }
      return fetchAdminTpsAllocation(id, activeElectionId)
    },
    [activeElectionId, isAdmin],
  )

  const fetchActivity = useCallback(
    async (id: string): Promise<TPSActivitySummary> => {
      if (!isAdmin) return { checkinsToday: 0, voted: 0, notVoted: 0, timeline: [] }
      return fetchAdminTpsActivity(id, activeElectionId)
    },
    [activeElectionId, isAdmin],
  )

  const value = useMemo(
    () => ({
      tpsList,
      getById,
      createEmpty,
      saveTPS,
      isKodeAvailable,
      refresh,
      loadDetail,
      fetchOperators,
      addOperator,
      removeOperator,
      fetchAllocation,
      fetchActivity,
      rotateQr,
      deleteTPS,
      loading,
      error,
    }),
    [
      addOperator,
      createEmpty,
      deleteTPS,
      error,
      fetchActivity,
      fetchAllocation,
      fetchOperators,
      getById,
      isKodeAvailable,
      loadDetail,
      loading,
      refresh,
      removeOperator,
      rotateQr,
      saveTPS,
      tpsList,
    ],
  )

  return <TPSAdminContext.Provider value={value}>{children}</TPSAdminContext.Provider>
}

export const useTPSAdminStore = () => {
  const context = useContext(TPSAdminContext)
  if (!context) throw new Error('useTPSAdminStore must be used within TPSAdminProvider')
  return context
}
