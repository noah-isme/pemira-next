import { getActiveElectionId } from '../state/activeElection'
import type { TPSActivitySummary, TPSAdmin, TPSAllocationSummary, TPSOperator, TPSStatus } from '../types/tpsAdmin'
import { apiRequest } from '../utils/apiClient'

type AdminTpsDTO = {
  id: number
  code: string
  name: string
  location: string
  capacity: number
  is_active: boolean
  open_time?: string | null
  close_time?: string | null
  pic_name?: string | null
  pic_phone?: string | null
  notes?: string | null
  has_active_qr: boolean
  created_at: string
  updated_at: string
}

type AdminTpsQrMetadata = {
  tps_id: number
  code: string
  name: string
  active_qr?: { id: number; created_at: string; is_active: boolean; token_hint: string } | null
}

type AdminTpsQrPrint = {
  tps_id: number
  code: string
  name: string
  qr_payload: string
}

type AdminTpsOperatorDTO = {
  user_id: number
  username: string
  name?: string
  email?: string
}

export type CreateTPSOperatorPayload = {
  username: string
  password: string
  name?: string
  email?: string
}

const toStatus = (isActive: boolean): TPSStatus => (isActive ? 'active' : 'inactive')

const normalizeText = (value?: string | null) => (value && value.trim() ? value : undefined)

const mapTps = (item: AdminTpsDTO): TPSAdmin => ({
  id: item.id.toString(),
  kode: item.code,
  nama: item.name,
  lokasi: item.location,
  kapasitas: item.capacity ?? 0,
  jamBuka: normalizeText(item.open_time),
  jamTutup: normalizeText(item.close_time),
  picNama: normalizeText(item.pic_name),
  picKontak: normalizeText(item.pic_phone),
  catatan: normalizeText(item.notes),
  status: toStatus(Boolean(item.is_active)),
  qrAktif: Boolean(item.has_active_qr),
  createdAt: item.created_at,
  updatedAt: item.updated_at,
})

const mapOperator = (op: AdminTpsOperatorDTO): TPSOperator => ({
  userId: op.user_id,
  username: op.username,
  name: op.name,
  email: op.email,
})

const unwrapItems = (response: any): AdminTpsDTO[] | null => {
  const candidates = [response, response?.items, response?.data, response?.data?.items, response?.data?.data, response?.data?.data?.items, response?.items?.items]
  const found = candidates.find((entry) => Array.isArray(entry))
  return (found as AdminTpsDTO[] | undefined) ?? null
}

const withElectionQuery = (path: string, electionId: number | null = getActiveElectionId()) => {
  if (!electionId) return path
  const connector = path.includes('?') ? '&' : '?'
  return `${path}${connector}election_id=${electionId}`
}

const buildBody = (payload: TPSAdmin) => ({
  code: payload.kode,
  name: payload.nama,
  location: payload.lokasi,
  capacity: payload.kapasitas,
  open_time: normalizeText(payload.jamBuka),
  close_time: normalizeText(payload.jamTutup),
  pic_name: normalizeText(payload.picNama),
  pic_phone: normalizeText(payload.picKontak),
  notes: normalizeText(payload.catatan),
})

export const fetchAdminTpsList = async (electionId: number | null = getActiveElectionId()): Promise<TPSAdmin[]> => {
  const response = await apiRequest<any>(withElectionQuery('/admin/tps', electionId))
  const items = unwrapItems(response)
  if (!items) {
    console.warn('TPS list response tidak sesuai ekspektasi, fallback ke daftar kosong', response)
    return []
  }
  return items.map(mapTps)
}

export const fetchAdminTpsDetail = async (id: string, electionId: number | null = getActiveElectionId()): Promise<TPSAdmin> => {
  const response = await apiRequest<any>(withElectionQuery(`/admin/tps/${id}`, electionId))
  const data = (response?.data ?? response) as AdminTpsDTO | undefined
  if (!data) {
    throw new Error('Invalid TPS detail response')
  }
  return mapTps(data)
}

export const createAdminTps = async (payload: TPSAdmin, electionId: number | null = getActiveElectionId()): Promise<TPSAdmin> => {
  const body = buildBody(payload)
  const response = await apiRequest<AdminTpsDTO>('/admin/tps', {
    method: 'POST',
    body: { ...body, election_id: electionId ?? getActiveElectionId(), is_active: payload.status === 'active' },
  })
  return mapTps(response)
}

export const updateAdminTps = async (id: string, payload: TPSAdmin, electionId: number | null = getActiveElectionId()): Promise<TPSAdmin> => {
  const body = { ...buildBody(payload), is_active: payload.status === 'active' }
  const response = await apiRequest<AdminTpsDTO>(withElectionQuery(`/admin/tps/${id}`, electionId), { method: 'PUT', body })
  return mapTps(response)
}

export const deleteAdminTps = async (id: string, electionId: number | null = getActiveElectionId()): Promise<void> => {
  await apiRequest(withElectionQuery(`/admin/tps/${id}`, electionId), { method: 'DELETE' })
}

export const fetchAdminTpsQrMetadata = async (id: string) => {
  const response = await apiRequest<AdminTpsQrMetadata>(`/admin/tps/${id}/qr`)
  const active = response?.active_qr
  return {
    // The metadata never carries the station secret, only its last four characters.
    qrToken: active ? `••••${active.token_hint}` : undefined,
    qrCreatedAt: active?.created_at,
    qrAktif: Boolean(active),
  }
}

export const rotateAdminTpsQr = async (id: string) => {
  const response = await apiRequest<AdminTpsQrMetadata>(`/admin/tps/${id}/qr/rotate`, { method: 'POST' })
  const active = response?.active_qr
  return {
    // The metadata never carries the station secret, only its last four characters.
    qrToken: active ? `••••${active.token_hint}` : undefined,
    qrCreatedAt: active?.created_at,
    qrAktif: Boolean(active),
  }
}

export const fetchAdminTpsQrForPrint = async (id: string) => {
  const response = await apiRequest<AdminTpsQrPrint>(`/admin/tps/${id}/qr/print`)
  return response.qr_payload
}

export const fetchAdminTpsOperators = async (id: string, electionId: number | null = getActiveElectionId()): Promise<TPSOperator[]> => {
  const path = electionId ? `/admin/elections/${electionId}/tps/${id}/operators` : `/admin/tps/${id}/operators`
  const response = await apiRequest<any>(path)
  const items = response?.data?.items ?? response?.items ?? response
  if (!Array.isArray(items)) return []
  return items.map((op: any) => ({
    userId: op.ID ?? op.user_id,
    username: op.Username ?? op.username,
    name: op.Name ?? op.name,
    email: op.Email ?? op.email,
  }))
}

export const createAdminTpsOperator = async (id: string, payload: CreateTPSOperatorPayload, electionId: number | null = getActiveElectionId()): Promise<TPSOperator> => {
  const path = electionId ? `/admin/elections/${electionId}/tps/${id}/operators` : `/admin/tps/${id}/operators`
  const response = await apiRequest<any>(path, {
    method: 'POST',
    body: payload,
  })
  return {
    userId: response.user_id ?? response.ID,
    username: response.username ?? response.Username,
    name: response.name ?? response.Name,
    email: response.email ?? response.Email,
  }
}

export const deleteAdminTpsOperator = async (tpsId: string, userId: number, electionId: number | null = getActiveElectionId()): Promise<void> => {
  const path = electionId ? `/admin/elections/${electionId}/tps/${tpsId}/operators/${userId}` : `/admin/tps/${tpsId}/operators/${userId}`
  await apiRequest(path, { method: 'DELETE' })
}

export const fetchAdminTpsAllocation = async (id: string, electionId: number | null = getActiveElectionId()): Promise<TPSAllocationSummary> => {
  const path = electionId ? `/admin/elections/${electionId}/tps/${id}/allocation` : `/admin/tps/${id}/allocation`
  const response = await apiRequest<any>(path)
  const data = response?.data ?? response
  return {
    totalTpsVoters: data?.total_tps_voters ?? 0,
    allocatedToThisTps: data?.allocated_to_this_tps ?? data?.total_tps_voters ?? 0,
    voted: data?.voted ?? 0,
    notVoted: data?.not_voted ?? 0,
    voters: Array.isArray(data?.voters)
      ? data.voters.map((item: any) => ({
          voterId: item.voter_id,
          nim: item.nim,
          name: item.name,
          hasVoted: Boolean(item.has_voted),
          votedAt: item.voted_at,
        }))
      : undefined,
  }
}

export const fetchAdminTpsActivity = async (id: string, electionId: number | null = getActiveElectionId()): Promise<TPSActivitySummary> => {
  const path = electionId ? `/admin/elections/${electionId}/tps/${id}/activity` : `/admin/tps/${id}/activity`
  const response = await apiRequest<any>(path)
  const data = response?.data ?? response
  return {
    checkinsToday: data?.checkins_today ?? 0,
    voted: data?.voted ?? 0,
    notVoted: data?.not_voted ?? 0,
    timeline: Array.isArray(data?.timeline)
      ? data.timeline.map((row: any) => ({
          hour: row.hour,
          checkins: row.checkins ?? row.checked_in ?? 0,
          approved: row.approved ?? 0,
          voted: row.voted ?? 0,
        }))
      : [],
  }
}
