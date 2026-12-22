'use client'

import dynamic from 'next/dynamic'
import LoadingScreen from '@/components/LoadingScreen'

// Browser-only view (camera / QR / signature canvas): loaded with next/dynamic and ssr: false so the library never
// runs on the server. The loading fallback is the one the SPA's lazy routes showed.
const View = dynamic(() => import('@/views/AdminCandidatePreview'), { ssr: false, loading: () => <LoadingScreen /> })

// /admin/kandidat/:id/preview (legacy route id 'admin-candidate-preview')
export default function Page() {
  return <View />
}
