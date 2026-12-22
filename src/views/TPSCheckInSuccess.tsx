import { useEffect } from 'react'
import { useNavigate, useSearchParams } from '@/router/compat'
import { CheckinStatus, programText } from '../components/tps-panel/CheckinStatus'
import PanelScreen from '../components/tps-panel/PanelScreen'
import StationGate, { type Station } from '../components/tps-panel/StationGate'
import { useCheckin } from '../hooks/useCheckin'
import { panelErrorText } from '../services/tpsPanel'
import { panelPath } from '../utils/panelPath'

const RETURN_AFTER_MS = 4000

const Result = ({ station, id, existing }: { station: Station; id: number; existing: boolean }): JSX.Element => {
  const navigate = useNavigate()
  const { item, error } = useCheckin(station, id)
  const back = panelPath(station)
  const shown = item !== null

  useEffect(() => {
    if (!shown) return
    const timer = setTimeout(() => navigate(back), RETURN_AFTER_MS)
    return () => clearTimeout(timer)
  }, [shown, navigate, back])

  return (
    <PanelScreen station={station} title={!item ? 'Check-in' : existing ? 'Pemilih sudah check-in sebelumnya' : 'Pemilih berhasil check-in'}>
      <section className="status-card">
        {!item && <p role="status">{error ? panelErrorText(error) : 'Memuat check-in...'}</p>}
        {item && (
          <>
            <dl className="detail-grid">
              <div>
                <dt>Nama</dt>
                <dd>{item.voter.name}</dd>
              </div>
              <div>
                <dt>NIM</dt>
                <dd>{item.voter.nim}</dd>
              </div>
              <div>
                <dt>Prodi, fakultas</dt>
                <dd>{programText(item.voter)}</dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  <CheckinStatus state={item.status} />
                </dd>
              </div>
            </dl>
            <p>{item.status === 'APPROVED' ? 'Pemilih memilih di ponselnya sendiri.' : 'Check-in ini belum disetujui: lihat antrean.'}</p>
          </>
        )}
      </section>
    </PanelScreen>
  )
}

const TPSCheckInSuccess = (): JSX.Element => {
  const [params] = useSearchParams()
  return <StationGate>{(station) => <Result station={station} id={Number(params.get('checkin')) || 0} existing={params.get('existing') === '1'} />}</StationGate>
}

export default TPSCheckInSuccess
