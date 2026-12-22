'use client'

import { Suspense, type ReactNode } from 'react'
import LoadingScreen from '../components/LoadingScreen'
import { useIsClient } from './useIsClient'

/**
 * Wrapper for the authenticated route-group layouts. Their pages read browser storage and the session
 * during render, so they render only on the client (the server and the hydration pass emit the loading screen).
 * The Suspense boundary is the one useSearchParams/useLocation from the compat module needs.
 */
export default function ClientOnlyGroup({ children }: { children: ReactNode }) {
  const isClient = useIsClient()
  if (!isClient) return <LoadingScreen />
  return <Suspense fallback={<LoadingScreen />}>{children}</Suspense>
}
