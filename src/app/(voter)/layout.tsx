'use client'

import type { ReactNode } from 'react'
import ProtectedRoute from '@/router/ProtectedRoute'
import ClientOnlyGroup from '@/router/ClientOnlyGroup'

// Voter pages (legacy requiresAuth): client-only; no voter session redirects to /login.
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <ClientOnlyGroup>
      <ProtectedRoute>{children}</ProtectedRoute>
    </ClientOnlyGroup>
  )
}
