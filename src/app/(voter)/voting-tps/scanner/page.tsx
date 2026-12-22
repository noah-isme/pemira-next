'use client'

import dynamic from 'next/dynamic'
import LoadingScreen from '@/components/LoadingScreen'

// Browser-only view (camera / QR / signature canvas): loaded with next/dynamic and ssr: false so the library never
// runs on the server. The loading fallback is the one the SPA's lazy routes showed.
const View = dynamic(() => import('@/views/TPSScanner'), { ssr: false, loading: () => <LoadingScreen /> })

// /voting-tps/scanner (legacy route id 'tps-scanner')
export default function Page() {
  return <View />
}
