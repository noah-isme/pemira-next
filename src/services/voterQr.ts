import { apiFetch } from '../utils/apiClient'

/** The QR an operator scans: valid for two minutes, so it is fetched again while it is on screen. */
export type VoterQRResult = {
  election_id: number
  payload: string
  issued_at: string
  expires_at: string
  refresh_after_seconds: number
  server_now: string
}

export const getVoterQr = async (options?: { signal?: AbortSignal }): Promise<VoterQRResult> =>
  (await apiFetch<{ data: VoterQRResult }>('/voters/me/tps/qr', { signal: options?.signal })).data

/** Refuses every QR shown so far; call `getVoterQr` for a new one. */
export const rotateVoterQr = async (): Promise<{ rotated_at: string }> =>
  (await apiFetch<{ data: { rotated_at: string } }>('/voters/me/tps/qr/rotate', { method: 'POST' })).data
