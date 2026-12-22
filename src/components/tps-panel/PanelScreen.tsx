import type { ReactNode } from 'react'
import { useNavigate } from '@/router/compat'
import { useAdminAuth } from '../../hooks/useAdminAuth'
import { panelPath } from '../../utils/panelPath'
import TPSPanelHeader from '../TPSPanelHeader'
import type { Station } from './StationGate'
import '../../styles/TPSPanel.css'

const ROLES: Record<string, string> = { TPS_OPERATOR: 'Petugas TPS', ADMIN: 'Admin', SUPER_ADMIN: 'Super admin' }

type PanelScreenProps = {
  station: Station
  title: string
  /** The dashboard itself has no way back. */
  back?: boolean
  children: ReactNode
}

/** The frame of every operator screen: station, operator with sign-out, title and the way back. */
const PanelScreen = ({ station, title, back = true, children }: PanelScreenProps): JSX.Element => {
  const navigate = useNavigate()
  const { user } = useAdminAuth()
  const operator = { name: user?.profile?.name ?? user?.username ?? '-', role: ROLES[user?.role ?? ''] ?? '' }
  return (
    <div className="tps-panel-page">
      <div className="panel-shell">
        <TPSPanelHeader operator={operator} locationLabel={station.label ?? `#${station.tpsId}`} />
        <section className="status-card">
          {back && (
            <button className="btn-link" type="button" onClick={() => navigate(panelPath(station))}>
              ← Kembali ke dashboard TPS
            </button>
          )}
          <h1>{title}</h1>
        </section>
        {children}
      </div>
    </div>
  )
}

export default PanelScreen
