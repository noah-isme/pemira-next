import { apiRequest } from '../utils/apiClient'
import { getActiveElectionId } from '../state/activeElection'
import type { ElectionResults } from './electionResults'

export type MonitoringLiveResponse = {
  election_id: number
  timestamp: string
  total_votes: number
  participation: {
    total_eligible: number
    total_voted: number
    participation_pct: number
  }
  /** Empty until the results are published; `results_state` says why. */
  candidate_votes: Record<string, number>
  results_state: ElectionResults['state']
  tps_stats: Array<{
    tps_id: number
    tps_name: string
    code?: string
    total_votes: number
    total_checkins?: number
    approved_checkins?: number
    pending_checkins?: number
    last_activity_at?: string
  }>
}

const unwrap = <T>(payload: { data?: T } | T): T => {
  if (payload && typeof payload === 'object' && 'data' in payload) {
    return (payload as { data: T }).data
  }
  return payload as T
}

export const fetchMonitoringLive = async (electionId: number = getActiveElectionId()): Promise<MonitoringLiveResponse> => {
  const response = await apiRequest<MonitoringLiveResponse | { data: MonitoringLiveResponse }>(`/admin/monitoring/live-count/${electionId}`, {
  })
  return unwrap(response)
}
