import { useMemo } from 'react'
import { isVoterRole } from '../config/access'
import { updateVoting, type SessionStatus, type SessionUser } from '../state/session'
import type { VoterProfile, VotingStatus } from '../types/voting'
import { useSession } from './useSession'

/** A signed-in voter. The session itself is in httpOnly cookies (src/state/session.ts). */
export type VotingSession = {
  user: SessionUser
  votingStatus: VotingStatus
  hasVoted: boolean
}

/** The session as the voter pages see it: only voter roles count as `authenticated`. */
export const useVotingSession = () => {
  const { status, user, failed, hasVoted, votingStatus } = useSession()
  const voter = user && isVoterRole(user.role) ? user : null

  const session = useMemo<VotingSession | null>(
    () => (voter ? { user: voter, votingStatus, hasVoted } : null),
    [voter, votingStatus, hasVoted],
  )

  /** Undefined without a signed-in voter; an account without a profile is shown by its username. */
  const mahasiswa = useMemo<VoterProfile | undefined>(() => {
    if (!voter) return undefined
    const { profile, username } = voter
    return { nama: profile?.name || username, nim: username, fakultas: profile?.faculty_name, prodi: profile?.study_program_name }
  }, [voter])

  const voterStatus: SessionStatus = status === 'authenticated' && !voter ? 'anonymous' : status
  return { status: voterStatus, failed, session, mahasiswa, updateSession: updateVoting }
}
