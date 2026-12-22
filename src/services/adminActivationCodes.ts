import { apiFetch } from '../utils/apiClient'

/** The voters a bulk action reaches; `{}` is the whole roll of the election. */
export type CodeFilter = {
  search?: string
  voter_type?: 'STUDENT' | 'LECTURER' | 'STAFF'
  faculty_code?: string
  cohort_year?: number
}

export type ActivationCode = { voter_id: number; identifier: string; name: string; code: string }

/** The answer of an issuance. No other request returns these codes. */
export type ActivationBatch = {
  /** Null when no voter needed a code. */
  batch_id: string | null
  expires_at: string | null
  issued: number
  skipped: { live_code: number; activated: number; inactive: number; no_account: number }
  /** How many of `skipped.live_code` hold a code issued for another election. */
  skipped_other_elections: number
  codes: ActivationCode[]
}

export type BatchSummary = { batch_id: string; issued_at: string; issued_by: string | null; count: number; live: number; used: number }

export type RevokeTarget = { batch_id: string } | { filter: CodeFilter }

const path = (electionId: number) => `/admin/elections/${electionId}/voters/activation-codes`

export const issueActivationCodes = async (electionId: number, filter: CodeFilter): Promise<ActivationBatch> =>
  (await apiFetch<{ data: ActivationBatch }>(path(electionId), { method: 'POST', json: { filter } })).data

export const listActivationBatches = async (electionId: number): Promise<BatchSummary[]> =>
  (await apiFetch<{ data: { items: BatchSummary[] } }>(path(electionId))).data.items

/** How many live codes a revocation would reach, and how many of them another election issued. Changes nothing. */
export const countLiveCodes = async (electionId: number, target: RevokeTarget): Promise<{ count: number; other_elections: number }> =>
  (await apiFetch<{ data: { count: number; other_elections: number } }>(`${path(electionId)}/revoke`, { method: 'POST', json: target })).data

/** Revokes the live codes if there are still `count` of them; 409 `COUNT_CHANGED` otherwise. */
export const revokeActivationCodes = async (electionId: number, target: RevokeTarget, count: number): Promise<number> =>
  (await apiFetch<{ data: { count: number } }>(`${path(electionId)}/revoke`, { method: 'POST', json: { ...target, confirm_count: count } })).data.count

/** How many voters an issuance would give a code. Issues nothing. */
export const countWithoutCode = async (electionId: number, filter: CodeFilter): Promise<number> =>
  (await apiFetch<{ data: { count: number } }>(path(electionId), { method: 'POST', json: { filter, count_only: true } })).data.count
