'use client'

import type { ReactNode } from 'react'
import SessionGuard from './SessionGuard'

/** Voter guard (layout of the `(voter)` route group): STUDENT, LECTURER, STAFF; others go to /login. */
const ProtectedRoute = ({ children }: { children: ReactNode }): JSX.Element => <SessionGuard area="voter">{children}</SessionGuard>

export default ProtectedRoute
