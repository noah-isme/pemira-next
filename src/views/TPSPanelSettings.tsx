import { useCallback, useEffect, useState } from 'react'
import { timeText } from '../components/tps-panel/CheckinStatus'
import PanelScreen from '../components/tps-panel/PanelScreen'
import StationGate, { type Station } from '../components/tps-panel/StationGate'
import { useSignOut } from '../hooks/useSignOut'
import { fetchPanelDashboard, panelErrorText } from '../services/tpsPanel'
import type { PanelDashboard } from '../types/tpsPanel'

const Settings = ({ station }: { station: Station }): JSX.Element => {
  const signOut = useSignOut()
  const { electionId, tpsId } = station
  const [data, setData] = useState<PanelDashboard | null>(null)
  const [error, setError] = useState<unknown>(null)

  const load = useCallback(
    (signal?: AbortSignal) =>
      fetchPanelDashboard({ electionId, tpsId }, signal).then(
        (loaded) => {
          setData(loaded)
          setError(null)
        },
        (e) => {
          if (!signal?.aborted) setError(e)
        },
      ),
    [electionId, tpsId],
  )
  useEffect(() => {
    const leaving = new AbortController()
    void load(leaving.signal)
    return () => leaving.abort()
  }, [load])

  const rows: [string, string][] = data
    ? [
        ['Nama', data.tps.name],
        ['Kode', data.tps.code],
        ['Lokasi', data.tps.location || '-'],
        ['Status', data.tps.status === 'ACTIVE' ? 'Aktif' : 'Tidak aktif'],
        ['Jam buka', `${data.tps.open_time.slice(0, 5)} sampai ${data.tps.close_time.slice(0, 5)}`],
        ['Petugas', data.me.name],
        ['Terakhir diperbarui', timeText(data.server_now)],
      ]
    : []

  return (
    <PanelScreen station={station} title="Informasi TPS">
      <section className="status-card">
        {!data && !error && <p role="status">Memuat informasi TPS...</p>}
        {error !== null && (
          <div role="alert">
            <p className="error-text">{panelErrorText(error)}</p>
            <button className="btn-table" type="button" onClick={() => void load()}>
              Coba lagi
            </button>
          </div>
        )}
        <dl className="detail-grid">
          {rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <button className="btn-table danger" type="button" onClick={() => void signOut('/admin/login')}>
          Keluar
        </button>
      </section>
    </PanelScreen>
  )
}

const TPSPanelSettings = (): JSX.Element => <StationGate>{(station) => <Settings key={station.tpsId} station={station} />}</StationGate>

export default TPSPanelSettings
