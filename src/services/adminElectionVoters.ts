import { getActiveElectionId } from '../state/activeElection'
import { apiRequest } from '../utils/apiClient'

// ========== Types ==========

export type ElectionVoterStatus = 'PENDING' | 'VERIFIED' | 'REJECTED' | 'VOTED' | 'BLOCKED'
export type VotingMethod = 'ONLINE' | 'TPS'
export type VoterType = 'STUDENT' | 'LECTURER' | 'STAFF'

export type ElectionVoterListItem = {
  election_voter_id: number
  voter_id: number
  nim: string
  name: string
  voter_type: VoterType
  status: ElectionVoterStatus
  voting_method: VotingMethod
  tps_id: number | null
  checked_in_at: string | null
  voted_at: string | null
  updated_at: string
  email?: string
  faculty_code?: string
  study_program_code?: string
  cohort_year?: number
}

export type UpdateElectionVoterRequest = {
  status?: ElectionVoterStatus
  voting_method?: VotingMethod
  tps_id?: number | null
}

// ========== API Functions ==========

/**
 * Update election voter status/method/tps
 * PATCH /admin/elections/{election_id}/voters/{election_voter_id}
 */
export const updateElectionVoter = async (
  electionVoterId: number,
  updates: UpdateElectionVoterRequest,
  electionId: number = getActiveElectionId()
): Promise<ElectionVoterListItem> => {
  const response = await apiRequest<{ data: ElectionVoterListItem } | ElectionVoterListItem>(
    `/admin/elections/${electionId}/voters/${electionVoterId}`,
    {
      method: 'PATCH',
      body: updates,
    }
  )
  // Handle both wrapped and unwrapped responses
  return (response as any).data || response as ElectionVoterListItem
}

/**
 * Blacklist voter
 * POST /admin/elections/{election_id}/voters/{voter_id}/blacklist
 */
export const blacklistVoter = async (
  voterId: number,
  reason?: string,
  electionId: number = getActiveElectionId()
): Promise<void> => {
  await apiRequest(
    `/admin/elections/${electionId}/voters/${voterId}/blacklist`,
    {
      method: 'POST',
      body: reason ? { reason } : undefined,
    }
  )
}

/**
 * Unblacklist voter
 * POST /admin/elections/{election_id}/voters/{voter_id}/unblacklist
 */
export const unblacklistVoter = async (
  voterId: number,
  electionId: number = getActiveElectionId()
): Promise<void> => {
  await apiRequest(
    `/admin/elections/${electionId}/voters/${voterId}/unblacklist`,
    {
      method: 'POST',
    }
  )
}
