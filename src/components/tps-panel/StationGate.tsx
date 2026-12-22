import { useEffect, type ReactNode } from 'react'
import { useLocation, useNavigate, useSearchParams } from '@/router/compat'
import { useActiveElection } from '../../hooks/useActiveElection'
import { useAdminAuth } from '../../hooks/useAdminAuth'
import { usePanelAssignments } from '../../hooks/usePanelAssignments'
import { useSignOut } from '../../hooks/useSignOut'
import type { StationRef } from '../../types/tpsPanel'
import '../../styles/TPSPanel.css'

export type Station = StationRef & {
  /** Name and code; null for a station that is not in the list of active ones. */
  label: string | null
}

const Notice = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className="tps-panel-page">
    <div className="panel-shell">
      <section className="status-card" role="status">
        <h1>{title}</h1>
        {children}
      </section>
    </div>
  </div>
)

/**
 * Settles which station a panel screen is about before showing it: `tpsId` of the address; without one, the only
 * station of the account, or the one it picks from its list.
 */
const StationGate = ({ children }: { children: (station: Station) => ReactNode }): JSX.Element => {
  const navigate = useNavigate()
  const signOut = useSignOut()
  const { pathname } = useLocation()
  const [params] = useSearchParams()
  const { isAdmin } = useAdminAuth()
  const { activeElectionId } = useActiveElection()
  const { items, failed, retry } = usePanelAssignments()

  const tpsId = Number(params.get('tpsId')) || null
  const open = (id: number) => {
    const next = new URLSearchParams(params)
    next.set('tpsId', String(id))
    return `${pathname}?${next}`
  }
  const only = !tpsId && items?.length === 1 ? open(items[0].tps.id) : null
  useEffect(() => {
    if (only) navigate(only, { replace: true })
  }, [navigate, only])

  if (failed) {
    return (
      <Notice title="Daftar TPS gagal dimuat">
        <p>Periksa koneksi lalu coba lagi.</p>
        <button className="btn-table primary" type="button" onClick={retry}>
          Coba lagi
        </button>
      </Notice>
    )
  }
  if (!items || only) return <Notice title="Memuat TPS..." />

  if (tpsId) {
    const assigned = items.find((i) => i.tps.id === tpsId)
    // An administrator may also open a station that is not active, which the list leaves out.
    if (assigned || isAdmin) {
      const label = assigned ? `${assigned.tps.name} (${assigned.tps.code})` : null
      return <>{children({ electionId: assigned?.election_id ?? items[0]?.election_id ?? activeElectionId, tpsId, label })}</>
    }
  }
  if (items.length === 0) {
    return (
      <Notice title="Anda belum ditugaskan ke TPS">
        <p>Hubungi admin untuk penugasan TPS.</p>
        <button className="btn-table" type="button" onClick={() => void signOut('/admin/login')}>
          Keluar
        </button>
      </Notice>
    )
  }
  return (
    <Notice title={tpsId ? 'Anda tidak ditugaskan di TPS ini' : 'Pilih TPS'}>
      <ul className="station-list">
        {items.map(({ tps }) => (
          <li key={tps.id}>
            <button className="btn-table primary" type="button" onClick={() => navigate(open(tps.id))}>
              {tps.name} ({tps.code})
            </button>
          </li>
        ))}
      </ul>
    </Notice>
  )
}

export default StationGate
