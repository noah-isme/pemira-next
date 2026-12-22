import { useNavigate, useSearchParams } from '@/router/compat'
import CheckinDesk from '../components/tps-panel/CheckinDesk'
import PanelScreen from '../components/tps-panel/PanelScreen'
import StationGate from '../components/tps-panel/StationGate'
import { panelPath } from '../utils/panelPath'

/** Checks a voter in by their QR or NIM, then shows whom. */
const TPSQRScanner = (): JSX.Element => {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  return (
    <StationGate>
      {(station) => (
        <PanelScreen station={station} title="Pindai QR pemilih">
          <CheckinDesk
            station={station}
            leaves
            focusNim={params.get('manual') === '1'}
            onCheckin={({ created, checkin }) =>
              navigate(panelPath(station, '/checkin-success', { checkin: checkin.id, ...(created ? {} : { existing: 1 }) }))
            }
          />
        </PanelScreen>
      )}
    </StationGate>
  )
}

export default TPSQRScanner
