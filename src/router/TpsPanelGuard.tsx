'use client'

import type { ReactNode } from 'react'
import SessionGuard from './SessionGuard'

/** Guard of /tps-panel/* (layout of the `(tps-panel)` route group): TPS_OPERATOR, ADMIN, SUPER_ADMIN. */
const TpsPanelGuard = ({ children }: { children: ReactNode }): JSX.Element => <SessionGuard area="tps-panel">{children}</SessionGuard>

export default TpsPanelGuard
