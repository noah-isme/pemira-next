import { apiRequest } from '../utils/apiClient'

export type CandidateShare = { candidate_id: number; votes: number; percentage: number }

export type ResultsLeaf = { channel: 'ONLINE' | 'TPS'; tps_id: number | null; tps_code: string | null; tps_name: string | null }

export type ResultsGroup = { key: string; leaves: ResultsLeaf[]; total_votes: number; candidates: CandidateShare[] }

type Base = { election_id: number; election_name: string }

/** `GET /elections/{id}/results`: per-candidate numbers exist only in the PUBLISHED state. */
export type ElectionResults =
  | (Base & { state: 'NOT_AVAILABLE' | 'FINALISING' | 'UNAVAILABLE' })
  | (Base & { state: 'WITHHELD'; sealed_at: string; total_votes: number })
  | (Base & {
      state: 'PUBLISHED'
      sealed_at: string
      total_votes: number
      candidates: Array<CandidateShare & { number: number; name: string }>
      groups: ResultsGroup[]
      channels: Array<{ channel: 'ONLINE' | 'TPS'; total_votes: number; candidates: CandidateShare[] }> | null
    })

export type SealStatus = {
  election_id: number
  state: 'NOT_ENDED' | 'FINALISING' | 'SEALED'
  sealed_at: string | null
  auto_seal_at: string | null
  can_seal: boolean
  alert: { code: string; at: string | null; message: string } | null
}

export const fetchElectionResults = async (electionId: number, options?: { signal?: AbortSignal }): Promise<ElectionResults> =>
  (await apiRequest<{ data: ElectionResults }>(`/elections/${electionId}/results`, { signal: options?.signal })).data

export const fetchSealStatus = async (electionId: number): Promise<SealStatus> =>
  (await apiRequest<{ data: SealStatus }>(`/admin/elections/${electionId}/seal`)).data

export const sealElection = async (electionId: number): Promise<void> => {
  await apiRequest(`/admin/elections/${electionId}/actions/seal`, { method: 'POST' })
}
