import { REQUEST_TIMEOUT, RETRY_DELAYS_MS } from '../config/polling'
import type { CheckinItem, CheckinPage, CheckinState, PanelDashboard, StationAssignment, StationRef, TimelinePoint } from '../types/tpsPanel'
import { apiFetch, isApiError } from '../utils/apiClient'
import { retryUncertain, withDeadline } from '../utils/resilience'

const base = ({ electionId, tpsId }: StationRef) => `/admin/elections/${electionId}/tps/${tpsId}`

const get = async <T>(path: string, signal?: AbortSignal, query?: Record<string, string | number | undefined>): Promise<T> =>
  (await withDeadline(REQUEST_TIMEOUT.getMs, (s) => apiFetch<{ data: T }>(path, { query, signal: s }), signal)).data

const post = async <T>(path: string, json?: unknown): Promise<T> =>
  (await withDeadline(REQUEST_TIMEOUT.postMs, (s) => apiFetch<{ data: T }>(path, { method: 'POST', json, signal: s }))).data

export const fetchAssignments = async (signal?: AbortSignal): Promise<StationAssignment[]> =>
  (await get<{ items: StationAssignment[] }>('/tps-panel/assignments', signal)).items

export const fetchPanelDashboard = (station: StationRef, signal?: AbortSignal) => get<PanelDashboard>(`${base(station)}/dashboard`, signal)

export const fetchPanelTimeline = async (station: StationRef, signal?: AbortSignal): Promise<TimelinePoint[]> =>
  (await get<{ points: TimelinePoint[] }>(`${base(station)}/stats/timeline`, signal)).points

export const fetchCheckins = (station: StationRef, query: { status: 'OPEN' | 'ALL' | CheckinState; limit?: number; before?: number }, signal?: AbortSignal) =>
  get<CheckinPage>(`${base(station)}/checkins`, signal, query)

export const fetchCheckin = async (station: StationRef, id: number, signal?: AbortSignal): Promise<CheckinItem> =>
  (await get<{ checkin: CheckinItem }>(`${base(station)}/checkins/${id}`, signal)).checkin

export type NewCheckin = { created: boolean; checkin: CheckinItem }

/** A voter's QR or typed NIM. Repeated while unanswered: a voter already open here gets the same check-in back. */
export const createCheckin = (station: StationRef, voter: { qrPayload: string } | { nim: string }, signal?: AbortSignal): Promise<NewCheckin> =>
  retryUncertain(
    () => ('nim' in voter ? post(`${base(station)}/checkin/manual`, { nim: voter.nim }) : post(`${base(station)}/checkin/scan`, { qr_payload: voter.qrPayload })),
    RETRY_DELAYS_MS.idempotentPost,
    signal,
  )

export type CheckinAction = 'approve' | 'reject' | 'cancel'

export const actOnCheckin = (station: StationRef, id: number, action: CheckinAction, reason?: string): Promise<unknown> =>
  post(`${base(station)}/checkins/${id}/${action}`, action === 'reject' ? { reason } : undefined)

const TEXTS: Record<string, string> = {
  QR_INVALID: 'QR tidak dikenali. Minta pemilih membuka QR di dasbornya.',
  QR_WRONG_KIND: 'Ini QR TPS, bukan QR pemilih. Minta pemilih membuka QR di dasbornya.',
  QR_EXPIRED: 'QR pemilih sudah kedaluwarsa. Minta pemilih memuat ulang QR.',
  QR_REVOKED: 'QR pemilih sudah diganti. Minta pemilih menunjukkan QR yang terbaru.',
  VOTER_NOT_FOUND: 'Pemilih tidak ditemukan. Periksa NIM.',
  ALREADY_VOTED: 'Pemilih sudah memberikan suara.',
  CHECKIN_EXPIRED: 'Check-in sudah kedaluwarsa. Minta pemilih check-in ulang.',
  CHECKIN_NOT_FOUND: 'Check-in tidak ditemukan.',
  VOTING_CLOSED: 'Pemungutan suara telah ditutup.',
  VOTING_NOT_OPEN: 'Voting belum dibuka.',
  TPS_NOT_ENABLED: 'Pemilihan ini tidak memakai TPS.',
  TPS_INACTIVE: 'TPS ini tidak aktif.',
  TPS_ACCESS_DENIED: 'Anda tidak ditugaskan di TPS ini.',
}

/** What a refused or unanswered panel request means for the operator. */
export function panelErrorText(error: unknown): string {
  if (!isApiError(error) || error.status >= 500) return 'Server belum menjawab. Periksa koneksi lalu coba lagi.'
  const details = (error.details ?? {}) as { reason?: string; tps?: { name: string } }
  if (error.code === 'NOT_ELIGIBLE') return details.reason === 'BLACKLISTED' ? 'Hak pilih pemilih ini diblokir.' : 'Pemilih tidak terdaftar di DPT pemilihan ini.'
  if (error.code === 'CHECKIN_EXISTS') return `Pemilih masih check-in di ${details.tps?.name ?? 'TPS lain'}.`
  if (error.code === 'RATE_LIMITED') return `Terlalu banyak percobaan. Coba lagi dalam ${error.retryAfter ?? 60} detik.`
  return TEXTS[error.code ?? ''] ?? error.message
}
