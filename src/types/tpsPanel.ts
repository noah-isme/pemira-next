import type { CheckinState } from '../services/tpsVoting'

/** What the operator panel receives (docs/tps-flow.md 5.2). Voter identity only: no candidate, no vote. */

export type { CheckinState }

/** The station every panel request is about. */
export type StationRef = { electionId: number; tpsId: number }

export type StationAssignment = { election_id: number; tps: { id: number; code: string; name: string; status: string } }

export type CheckinItem = {
  id: number
  status: CheckinState
  source: string
  voter: { id: number; nim: string; name: string; faculty: string | null; study_program: string | null; cohort_year: number | null }
  created_at: string
  expires_at: string
  approved_at: string | null
  ended_at: string | null
  rejection_reason: string | null
  approved_by_name: string | null
}

export type CheckinSummary = Record<'pending' | 'approved' | 'used' | 'rejected' | 'expired' | 'cancelled', number>

export type CheckinPage = { items: CheckinItem[]; summary: CheckinSummary; server_now: string; next_before: number | null }

export type PanelDashboard = {
  election: { id: number; status: string; voting_start_at: string | null; voting_end_at: string | null }
  tps: { id: number; code: string; name: string; location: string; status: string; open_time: string; close_time: string }
  me: { user_id: number; name: string; role: string }
  summary: CheckinSummary
  last_activity_at: string | null
  server_now: string
}

export type TimelinePoint = { hour: string; checked_in: number; voted: number }
