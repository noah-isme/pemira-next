'use client'

import type { ReactNode } from 'react'
import { CandidateAdminProvider } from '@/hooks/useCandidateAdminStore'

// The candidate store, shared by the list, the form and the preview; no other page loads candidates through it.
export default function Layout({ children }: { children: ReactNode }) {
  return <CandidateAdminProvider>{children}</CandidateAdminProvider>
}
