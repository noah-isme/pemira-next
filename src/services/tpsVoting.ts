import { REQUEST_TIMEOUT, RETRY_DELAYS_MS } from '../config/polling'
import { castMarkers } from '../state/castMarkers'
import { getSession } from '../state/session'
import { apiFetch, isApiError } from '../utils/apiClient'
import { retryUncertain, withDeadline } from '../utils/resilience'
import { castOutcomeUnknown, fetchRecordedVote, settleOnlineCast } from './onlineVoting'

/** The voter's side of a station visit (docs/tps-flow.md 5.1). */

export type CheckinState = 'PENDING' | 'APPROVED' | 'USED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED'

export type VoterCheckin = {
  id: number
  status: CheckinState
  source: string
  tps: { id: number; code: string; name: string }
  created_at: string
  expires_at: string
  approved_at: string | null
  ended_at: string | null
  rejection_reason: string | null
}

export type TpsStatus = {
  server_now: string
  election: {
    id: number
    status: string
    voting_start_at: string | null
    voting_end_at: string | null
    voting_open: boolean
    tps_enabled: boolean
  }
  voter: {
    eligible: boolean
    has_voted: boolean
    voted_at: string | null
    voted_method: 'ONLINE' | 'TPS' | null
    voted_tps: { id: number; name: string } | null
  }
  /** The most recent check-in of the election, in any state. */
  checkin: VoterCheckin | null
}

export const TPS_PATHS = {
  entry: '/voting-tps',
  scanner: '/voting-tps/scanner',
  validate: '/voting-tps/validate',
  vote: '/voting-tps/vote',
  success: '/voting-tps/success',
  dashboardQr: '/dashboard?qr=1',
} as const

/** The screen the server's state belongs to; null when no visit is under way (none yet, or the last one ended). */
export function stepOf({ voter, checkin }: TpsStatus): string | null {
  if (voter.has_voted) return TPS_PATHS.success
  if (checkin?.status === 'PENDING') return TPS_PATHS.validate
  if (checkin?.status === 'APPROVED') return TPS_PATHS.vote
  return null
}

/** Statuses of an election that takes no more votes. */
export const CLOSED_STATUSES = ['VOTING_CLOSED', 'CLOSED', 'RECAP', 'ARCHIVED']

/** Voting is over, as opposed to not yet begun. */
export const votingEnded = ({ server_now, election }: TpsStatus): boolean =>
  !election.voting_open &&
  (CLOSED_STATUSES.includes(election.status) || (election.voting_end_at !== null && Date.parse(election.voting_end_at) <= Date.parse(server_now)))

export const fetchTpsStatus = async (signal?: AbortSignal): Promise<TpsStatus> =>
  (await withDeadline(REQUEST_TIMEOUT.getMs, (s) => apiFetch<{ data: TpsStatus }>('/voting/tps/status', { signal: s }), signal)).data

/** Both are repeated by themselves: the same scan returns the open check-in, the same cancel the cancelled one. */
const post = async (path: string, json: unknown, signal?: AbortSignal): Promise<VoterCheckin> =>
  (
    await retryUncertain(
      () => withDeadline(REQUEST_TIMEOUT.postMs, (s) => apiFetch<{ data: { checkin: VoterCheckin } }>(path, { method: 'POST', json, signal: s }), signal),
      RETRY_DELAYS_MS.idempotentPost,
      signal,
    )
  ).data.checkin

export const scanStation = (qrPayload: string, signal?: AbortSignal) => post('/tps/checkin/scan', { qr_payload: qrPayload }, signal)
export const cancelCheckin = (checkinId: number, signal?: AbortSignal) => post('/tps/checkin/cancel', { checkin_id: checkinId }, signal)

// --------------------------------------------------------------------------------------------------- the cast

/** Everything the server says about a recorded vote: how, when and where. Never the choice. */
export type VoteConfirmation = { method: 'ONLINE' | 'TPS'; voted_at: string; tps?: { id: number; name: string } | null }

/** Of the signed-in voter only. */
const mine = () => castMarkers(getSession().user?.id)

/** The check-ins this tab holds a key of this voter for. */
export const unsettledCheckins = (markers = mine()): number[] => markers.ids('tps-cast-key')

/**
 * Whether a vote was sent for this check-in without an answer that settles it: it may be recorded, so no choice may
 * be presented as the first. The idempotency key exists exactly that long, also over a reload, and names no choice.
 */
export const castUnsettled = (checkinId: number, markers = mine()): boolean => markers.get('tps-cast-key', checkinId) !== null

const castKey = (checkinId: number, markers = mine()): string => {
  const known = markers.get('tps-cast-key', checkinId)
  if (known) return known
  const key = crypto.randomUUID()
  markers.set('tps-cast-key', checkinId, key)
  return key
}

const settleCast = (checkinId: number, markers = mine()) => markers.remove('tps-cast-key', checkinId)

/**
 * The visit, never with "has not voted" for a vote that was sent and may still be recorded. The status read does not
 * see a cast that is not committed yet, so once such a check-in is over the receipt is asked, which does. Until that
 * settles it this throws (`VoteOutcomePendingError`, or what the request failed with) and the key stays.
 */
export const fetchVisit = async (signal?: AbortSignal): Promise<TpsStatus> => {
  const markers = mine() // of the voter whose status this is, whoever is signed in when the answer comes
  const settle = (ids: number[]) => ids.forEach((id) => settleCast(id, markers))
  const status = await fetchTpsStatus(signal)
  const { voter, checkin, election } = status
  if (voter.has_voted) {
    settle(unsettledCheckins(markers))
    settleOnlineCast(election.id, markers)
    return status
  }
  // The server opens a check-in only after the one before has ended without a vote.
  if (checkin) settle(unsettledCheckins(markers).filter((id) => id < checkin.id))
  const over = votingEnded(status) || (checkin !== null && !['PENDING', 'APPROVED'].includes(checkin.status))
  if (!over || (unsettledCheckins(markers).length === 0 && !castOutcomeUnknown(election.id))) return status
  const vote = await withDeadline(REQUEST_TIMEOUT.getMs, (s) => fetchRecordedVote(election.id, { signal: s }), signal)
  settle(unsettledCheckins(markers))
  if (!vote) return status // the online page still has to say that a ballot sent there was not recorded
  settleOnlineCast(election.id, markers)
  return fetchTpsStatus(signal)
}

/** Refusals the server decides only after looking for an earlier vote: with one of these, none is recorded. */
const NO_VOTE_RECORDED = [
  'CHECKIN_REQUIRED',
  'CHECKIN_EXPIRED',
  'VOTING_CLOSED',
  'VOTING_NOT_OPEN',
  'TPS_NOT_ENABLED',
  'NOT_ELIGIBLE',
  'CANDIDATE_INVALID',
]

/** Sends the ballot once. Every attempt for a check-in carries the same key until the server settles it. */
export async function castTpsVote(checkinId: number, candidateId: number, signal?: AbortSignal): Promise<VoteConfirmation> {
  const markers = mine() // the session can end before the answer comes
  const repeated = castUnsettled(checkinId, markers)
  const key = castKey(checkinId, markers)
  try {
    const { data } = await withDeadline(
      REQUEST_TIMEOUT.postMs,
      (s) =>
        apiFetch<{ data: VoteConfirmation }>('/voting/tps/cast', {
          method: 'POST',
          headers: { 'Idempotency-Key': key },
          json: { candidate_id: candidateId },
          signal: s,
        }),
      signal,
    )
    settleCast(checkinId, markers)
    return data
  } catch (e) {
    // A 429 never says "not recorded", not even for a first cast: only that the answer has to be asked for later.
    // Any other refusal before the vote was looked for (401, another account) says nothing about an earlier cast.
    const refused = isApiError(e) && e.status < 500 && e.status !== 429
    if (refused && (!repeated || e.code === 'ALREADY_VOTED' || NO_VOTE_RECORDED.includes(e.code ?? ''))) settleCast(checkinId, markers)
    throw e
  }
}
