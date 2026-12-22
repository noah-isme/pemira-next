'use client'

import { useEffect, type ReactNode } from 'react'
// Toast before Popup: same module (and therefore stylesheet) order as pemira/src/App.tsx.
import { ToastProvider } from '@/components/Toast'
import { PopupProvider } from '@/components/Popup'
import { ActiveElectionProvider } from '@/hooks/useActiveElection'
import { DPTAdminProvider } from '@/hooks/useDPTAdminStore'
import { TPSAdminProvider } from '@/hooks/useTPSAdminStore'
import { bootSession } from '@/state/session'

/**
 * Provider stack of the legacy SPA (pemira/src/App.tsx:19-26), in the same order. Mounted once in the root
 * layout so it spans every route group and keeps its state across client navigations, as it did above
 * <BrowserRouter>. The candidate store is mounted with the pages that use it (admin/kandidat/layout.tsx), so that no
 * TPS panel carries a candidate. The session has no provider: it is a store of its own (src/state/session.ts), started here.
 */
export default function Providers({ children }: { children: ReactNode }) {
  useEffect(bootSession, [])
  return (
    <PopupProvider>
      <ToastProvider>
        <ActiveElectionProvider>
          <TPSAdminProvider>
            <DPTAdminProvider>{children}</DPTAdminProvider>
          </TPSAdminProvider>
        </ActiveElectionProvider>
      </ToastProvider>
    </PopupProvider>
  )
}
