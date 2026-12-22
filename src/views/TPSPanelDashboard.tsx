import { useNavigate } from '@/router/compat'
import PanelScreen from '../components/tps-panel/PanelScreen'
import StationBoard from '../components/tps-panel/StationBoard'
import StationGate, { type Station } from '../components/tps-panel/StationGate'
import { useTPSPanelStore } from '../hooks/useTPSPanelStore'
import { openCameraPage } from '../utils/cameraPage'
import { panelPath } from '../utils/panelPath'

const Dashboard = ({ station }: { station: Station }): JSX.Element => {
  const navigate = useNavigate()
  const store = useTPSPanelStore(station)
  return (
    <PanelScreen station={station} title="Check-in pemilih" back={false}>
      <div className="panel-actions">
        <button className="btn-table primary" type="button" onClick={() => openCameraPage(panelPath(station, '/scan-qr'))}>
          Pindai QR pemilih
        </button>
        <button className="btn-table primary" type="button" onClick={() => openCameraPage(panelPath(station, '/scan-qr', { manual: 1 }))}>
          Input NIM
        </button>
        <button className="btn-table" type="button" onClick={() => navigate(panelPath(station, '/riwayat'))}>
          Riwayat
        </button>
        <button className="btn-table" type="button" onClick={() => navigate(panelPath(station, '/settings'))}>
          Informasi TPS
        </button>
      </div>
      <StationBoard store={store} onOpen={(item) => navigate(panelPath(station, `/detail/${item.id}`))} />
    </PanelScreen>
  )
}

const TPSPanelDashboard = (): JSX.Element => <StationGate>{(station) => <Dashboard key={station.tpsId} station={station} />}</StationGate>

export default TPSPanelDashboard
