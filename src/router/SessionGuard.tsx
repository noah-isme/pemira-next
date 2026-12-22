'use client'

import { Fragment, useEffect, type CSSProperties, type ReactNode } from 'react'
import LoadingScreen from '../components/LoadingScreen'
import { signInPathOf, turnAway, type Area } from '../config/access'
import { useSession } from '../hooks/useSession'
import { loadSession } from '../state/session'
import { reloadPage } from '../utils/leavePage'
import { showPage } from '../utils/pageSight'
import { Navigate } from './compat'

type Props = { area: Area; children: ReactNode }

const CENTRED: CSSProperties = { display: 'grid', placeItems: 'center', alignContent: 'center', gap: '1rem', minHeight: '100vh', padding: '1rem', textAlign: 'center' }

/**
 * "Back" can bring a page back from memory exactly as it was left (back/forward cache): after a sign-out, the previous
 * voter's ballot with the choice on it, for whoever holds the device now. So a page goes out of sight as it is left, and
 * one that comes back is loaded anew, which asks the server who is signed in.
 */
function useNoRestore(): void {
  useEffect(() => {
    const onHide = () => showPage(false)
    const onShow = (e: PageTransitionEvent) => (e.persisted ? reloadPage() : showPage(true))
    window.addEventListener('pagehide', onHide)
    window.addEventListener('pageshow', onShow)
    return () => {
      window.removeEventListener('pagehide', onHide)
      window.removeEventListener('pageshow', onShow)
    }
  }, [])
}

/**
 * Client guard of a protected area. `src/proxy.ts` has already refused a page request without a suitable session;
 * this one covers what happens without a page request: a session that ends while a page is open, and a client
 * navigation answered from the router's cache. It redirects only once the session is known.
 */
export default function SessionGuard({ area, children }: Props): JSX.Element {
  const { status, user, failed, accountChanged } = useSession({ verified: true })
  useNoRestore()

  // In place of the page, so what was chosen or typed on it is gone. It stays until it is read. The refusal is the last
  // request's only (a read, or the repeat of a vote whose answer was lost): it says nothing about what was sent before.
  if (accountChanged) {
    return (
      <div role="alert" style={CENTRED}>
        <h1>Akun di browser ini sudah berganti</h1>
        <p>
          Permintaan terakhir dari halaman ini ditolak karena akun lain sudah masuk di browser ini. Muat ulang halaman ini. Jika akun yang
          tampil bukan milik Anda, keluar, lalu masuk dengan akun Anda sendiri.
        </p>
        {area === 'voter' && (
          <p>Jika Anda sudah mengirim suara sebelum ini, suara itu mungkin sudah tercatat. Masuk dengan akun Anda sendiri untuk memeriksanya.</p>
        )}
        <button type="button" className="btn-primary" onClick={reloadPage}>
          Muat ulang
        </button>
      </div>
    )
  }
  if (failed) {
    return (
      <div role="alert" style={CENTRED}>
        <p>Sesi Anda tidak dapat diperiksa. Periksa koneksi lalu coba lagi.</p>
        <button type="button" className="btn-primary" onClick={() => void loadSession()}>
          Coba lagi
        </button>
      </div>
    )
  }
  if (status === 'loading') return <LoadingScreen message="Memeriksa sesi..." fullScreen />

  const elsewhere = user ? turnAway(area, user.role) : signInPathOf(area)
  // Keyed by the account: what a page holds, a ballot choice for one, never passes to the next user of the tab.
  return elsewhere ? <Navigate to={elsewhere} replace /> : <Fragment key={user?.id}>{children}</Fragment>
}
