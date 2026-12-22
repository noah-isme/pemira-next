import { apiFetch } from '../utils/apiClient'

export type VoterCode = {
  voter_id: number
  identifier: string
  name: string
  purpose: 'ACTIVATE' | 'RESET'
  /** 12 characters, ungrouped. No other request returns it. */
  code: string
  expires_at: string
}

/** POST /admin/voters/{voterID}/reset-code: a new code for one voter. The previous unused one stops working. */
export const issueVoterCode = async (voterId: number): Promise<VoterCode> =>
  (await apiFetch<{ data: VoterCode }>(`/admin/voters/${voterId}/reset-code`, { method: 'POST' })).data
