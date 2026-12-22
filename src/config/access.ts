/**
 * Who may open which protected pages (plan step 16). One table for the two places that decide it: `src/proxy.ts`
 * (at the HTTP level, before any script runs) and the client guards (`src/router/SessionGuard.tsx`). The API
 * checks every request again on its own (`requireAuth`); a page alone shows no data.
 */
export const VOTER_ROLES = ['STUDENT', 'LECTURER', 'STAFF'] as const
export const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN'] as const
export const TPS_PANEL_ROLES = ['TPS_OPERATOR', ...ADMIN_ROLES] as const

/**
 * The request header naming the account a page was opened by, and the code of the server's refusal when the session
 * belongs to another one: the tabs of a browser share their cookies, so a page can outlive the account it shows.
 */
export const ACCOUNT_HEADER = 'X-Expected-Account'
export const ACCOUNT_MISMATCH = 'ACCOUNT_MISMATCH'

export type Area = 'voter' | 'admin' | 'tps-panel'

const AREA_ROLES: Record<Area, readonly string[]> = { voter: VOTER_ROLES, admin: ADMIN_ROLES, 'tps-panel': TPS_PANEL_ROLES }

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`)

/** The protected area a page path belongs to, or null for a public page (`/admin/login` is one). */
export function areaOf(path: string): Area | null {
  if (under(path, '/admin/login')) return null
  if (under(path, '/tps-panel') || under(path, '/admin/tps/panel')) return 'tps-panel'
  if (under(path, '/admin')) return 'admin'
  if (under(path, '/dashboard') || under(path, '/voting') || under(path, '/voting-tps')) return 'voter'
  return null
}

export const isVoterRole = (role: string) => (VOTER_ROLES as readonly string[]).includes(role)
export const isAdminRole = (role: string) => (ADMIN_ROLES as readonly string[]).includes(role)
export const isTpsPanelRole = (role: string) => (TPS_PANEL_ROLES as readonly string[]).includes(role)

export const signInPathOf = (area: Area): string => (area === 'voter' ? '/login' : '/admin/login')

/** Where a role starts after signing in; null for a role without any page (Go's unused committee roles). */
export function homeOf(role: string): string | null {
  if (isVoterRole(role)) return '/dashboard'
  if (isAdminRole(role)) return '/admin'
  return isTpsPanelRole(role) ? '/tps-panel' : null
}

/**
 * Where a signed-in role is sent instead of a page of `area`; null if it may stay. A TPS operator goes from the
 * admin pages to the panel; any other wrong role goes to the sign-in page of the area, as in the SPA.
 */
export function turnAway(area: Area, role: string): string | null {
  if (AREA_ROLES[area].includes(role)) return null
  return area === 'admin' && isTpsPanelRole(role) ? '/tps-panel' : signInPathOf(area)
}
