'use client'

import type { ReactNode } from 'react'
import { PanelAssignmentsProvider } from '@/hooks/usePanelAssignments'
import TpsPanelGuard from '@/router/TpsPanelGuard'
import ClientOnlyGroup from '@/router/ClientOnlyGroup'

// TPS panel pages (fix (d)): client-only; requires a TPS_OPERATOR, ADMIN or SUPER_ADMIN session.
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <ClientOnlyGroup>
      <TpsPanelGuard>
        <PanelAssignmentsProvider>{children}</PanelAssignmentsProvider>
      </TpsPanelGuard>
    </ClientOnlyGroup>
  )
}
