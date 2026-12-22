'use client'

import { usePathname } from 'next/navigation'
import type { ReactNode } from 'react'
import { areaOf } from '../config/access'
import SessionGuard from './SessionGuard'

/**
 * Admin guard (layout of the `(admin)` route group): ADMIN and SUPER_ADMIN; `/admin/tps/panel` is in this group
 * too and is also open to TPS_OPERATOR. An operator elsewhere is sent to /tps-panel, others to /admin/login.
 */
const AdminProtectedRoute = ({ children }: { children: ReactNode }): JSX.Element => (
  <SessionGuard area={areaOf(usePathname()) ?? 'admin'}>{children}</SessionGuard>
)

export default AdminProtectedRoute
