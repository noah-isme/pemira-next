'use client'

import type { ReactNode } from 'react'
import AdminProtectedRoute from '@/router/AdminProtectedRoute'
import ClientOnlyGroup from '@/router/ClientOnlyGroup'

// Admin pages (legacy requiresAdminAuth): client-only; ADMIN and SUPER_ADMIN (src/config/access.ts).
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <ClientOnlyGroup>
      <AdminProtectedRoute>{children}</AdminProtectedRoute>
    </ClientOnlyGroup>
  )
}
