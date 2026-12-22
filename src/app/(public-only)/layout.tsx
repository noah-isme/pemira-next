'use client'

import type { ReactNode } from 'react'
import PublicOnlyRoute from '@/router/PublicOnlyRoute'

// Public-only pages (legacy publicOnly): server-prerendered; a voter session redirects to /dashboard.
export default function Layout({ children }: { children: ReactNode }) {
  return <PublicOnlyRoute>{children}</PublicOnlyRoute>
}
