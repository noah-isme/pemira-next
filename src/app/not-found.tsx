'use client'

import dynamic from 'next/dynamic'

// Unknown URLs render the landing page, as the SPA's `*` route did (pemira/src/router/routes.ts:123-127).
// Deviation: the response status is now 404 (the SPA answered 200 for every path).
// Loaded lazily: the root not-found boundary is part of every route's tree, and a static import put the landing
// page's stylesheets (HeroSection/StagesSection/VotingModeSection/...) on every page, where they overrode the
// page's own rules (visual parity pass, docs/parity/visual-parity.md). With next/dynamic the landing chunk and its
// CSS load only when this boundary actually renders; it is still server-rendered.
const LandingPage = dynamic(() => import('@/views/LandingPage'))

export default function NotFound() {
  return <LandingPage />
}
