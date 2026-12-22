import { isAdminRole, isTpsPanelRole } from '../config/access'
import type { SessionStatus, SessionUser } from '../state/session'
import { useSession } from './useSession'

/**
 * The session as the admin pages and the TPS panel see it: only ADMIN, SUPER_ADMIN and TPS_OPERATOR count as
 * `authenticated`; a voter's session is `anonymous` here. Admin API calls need `isAdmin`; the TPS panel's calls
 * are also open to an operator (`signedIn`).
 */
export const useAdminAuth = () => {
  const { status, user: current } = useSession()
  const user: SessionUser | null = current && isTpsPanelRole(current.role) ? current : null
  const staffStatus: SessionStatus = status === 'authenticated' && !user ? 'anonymous' : status
  return { status: staffStatus, user, signedIn: user !== null, isAdmin: user !== null && isAdminRole(user.role) }
}
