'use client'

import type { ReactNode } from 'react'
import { Navigate } from '@/router/compat'
import { useVotingSession } from '../hooks/useVotingSession'

type PublicOnlyRouteProps = {
  children: ReactNode
  redirectTo?: string
}

/**
 * Guard of the `(public-only)` route group: a voter session redirects to /dashboard, as in the SPA. These pages
 * are public and prerendered, so they stay visible while the session is `loading`; only `authenticated` redirects.
 */
const PublicOnlyRoute = ({ children, redirectTo = '/dashboard' }: PublicOnlyRouteProps): JSX.Element => {
  const { status } = useVotingSession()

  if (status === 'authenticated') {
    return <Navigate to={redirectTo} replace />
  }

  return <>{children}</>
}

export default PublicOnlyRoute
