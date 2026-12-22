import { castOutcomeUnknown } from './onlineVoting'
import { TPS_PATHS, unsettledCheckins } from './tpsVoting'

/**
 * Where to find out what became of a vote that this tab sent and got no answer for, or null when there is none.
 * While there is one, "has not voted" is not shown as a fact: the vote may be recorded.
 */
export const unansweredCastPath = (electionId: number | undefined): string | null => {
  if (typeof window === 'undefined') return null
  if (unsettledCheckins().length > 0) return TPS_PATHS.vote
  return electionId !== undefined && castOutcomeUnknown(electionId) ? '/voting' : null
}
