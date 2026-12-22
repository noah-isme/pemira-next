import { useState } from 'react'
import { useNavigate } from '@/router/compat'
import AdminLayout from '../components/admin/AdminLayout'
import CheckinDesk from '../components/tps-panel/CheckinDesk'
import { CheckinStatus } from '../components/tps-panel/CheckinStatus'
import StationBoard from '../components/tps-panel/StationBoard'
import StationGate, { type Station } from '../components/tps-panel/StationGate'
import { PanelAssignmentsProvider } from '../hooks/usePanelAssignments'
import { useTPSPanelStore } from '../hooks/useTPSPanelStore'
import type { NewCheckin } from '../services/tpsPanel'
import '../styles/AdminTPSPanel.css'

const Panel = ({ station }: { station: Station }): JSX.Element => {
  const navigate = useNavigate()
  const store = useTPSPanelStore(station)
  const [last, setLast] = useState<NewCheckin | null>(null)

  return (
    <div className="admin-tps-panel panel-shell">
      <header className="panel-header card">
        <div>
          <p className="eyebrow">Panel TPS</p>
          <h1>{store.dashboard ? `${store.dashboard.tps.name} (${store.dashboard.tps.code})` : (station.label ?? 'TPS')}</h1>
          {store.dashboard && <p className="muted">Lokasi: {store.dashboard.tps.location || '-'}</p>}
        </div>
        <div className="header-actions">
          <button className="btn-outline" type="button" onClick={() => navigate(`/admin/tps/${station.tpsId}`)}>
            Lihat detail TPS
          </button>
          <button className="btn-outline" type="button" onClick={() => navigate('/admin/monitoring')}>
            Monitoring
          </button>
        </div>
      </header>

      <CheckinDesk
        station={station}
        onCheckin={(result) => {
          setLast(result)
          void store.refresh()
        }}
      />
      {last && (
        <div className="success-box" role="status">
          <strong>{last.created ? 'Pemilih berhasil check-in' : 'Pemilih sudah check-in sebelumnya'}</strong>
          <p>
            {last.checkin.voter.name} ({last.checkin.voter.nim}) <CheckinStatus state={last.checkin.status} />
          </p>
        </div>
      )}
      <StationBoard store={store} />
    </div>
  )
}

/** The operator panel for administrators, inside the admin pages. */
const AdminTPSPanel = (): JSX.Element => (
  <AdminLayout title="Panel TPS">
    <PanelAssignmentsProvider>
      <StationGate>{(station) => <Panel key={station.tpsId} station={station} />}</StationGate>
    </PanelAssignmentsProvider>
  </AdminLayout>
)

export default AdminTPSPanel
