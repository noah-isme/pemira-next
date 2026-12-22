import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from '@/router/compat'
import { CheckinStatus, dateTimeText, STATE_LABELS } from '../components/tps-panel/CheckinStatus'
import PanelScreen from '../components/tps-panel/PanelScreen'
import StationGate, { type Station } from '../components/tps-panel/StationGate'
import { CHECKIN_PAGE_DEFAULT } from '../config/tps'
import { fetchCheckins, panelErrorText } from '../services/tpsPanel'
import type { CheckinItem, CheckinState } from '../types/tpsPanel'
import { panelPath } from '../utils/panelPath'

type Filter = 'ALL' | CheckinState

const remark = (item: CheckinItem): string => {
  if (item.rejection_reason) return item.rejection_reason
  return item.approved_by_name ? `Disetujui oleh ${item.approved_by_name}` : '-'
}

const History = ({ station }: { station: Station }): JSX.Element => {
  const navigate = useNavigate()
  const { electionId, tpsId } = station
  const [filter, setFilter] = useState<Filter>('ALL')
  const [search, setSearch] = useState('')
  const [items, setItems] = useState<CheckinItem[]>([])
  /** null: nothing older. */
  const [before, setBefore] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)

  const load = useCallback(
    async (status: Filter, olderThan: number | null, signal?: AbortSignal) => {
      setLoading(true)
      setError(null)
      try {
        const page = await fetchCheckins({ electionId, tpsId }, { status, limit: CHECKIN_PAGE_DEFAULT, before: olderThan ?? undefined }, signal)
        setItems((known) => (olderThan ? [...known, ...page.items] : page.items))
        setBefore(page.next_before)
      } catch (e) {
        if (!signal?.aborted) setError(e)
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [electionId, tpsId],
  )

  useEffect(() => {
    const leaving = new AbortController()
    void Promise.resolve().then(() => load(filter, null, leaving.signal))
    return () => leaving.abort()
  }, [filter, load])

  const query = search.trim().toLowerCase()
  const shown = items.filter(({ voter }) => voter.name.toLowerCase().includes(query) || voter.nim.toLowerCase().includes(query))
  const ready = !loading && error === null

  return (
    <PanelScreen station={station} title="Riwayat check-in">
      <section className="status-card">
        <div className="history-filters">
          <label>
            Status
            <select value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
              <option value="ALL">Semua</option>
              {Object.entries(STATE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Cari nama atau NIM
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
          </label>
        </div>

        <div className="history-table-wrapper">
          <table className="history-table">
            <thead>
              <tr>
                <th>Check-in</th>
                <th>Nama</th>
                <th>NIM</th>
                <th>Status</th>
                <th>Disetujui</th>
                <th>Selesai</th>
                <th>Keterangan</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && ready && (
                <tr>
                  <td colSpan={7}>
                    <div className="empty-queue">Tidak ada check-in{before && query ? ' di antara yang sudah dimuat' : ''}.</div>
                  </td>
                </tr>
              )}
              {shown.map((item) => (
                <tr key={item.id}>
                  <td>{dateTimeText(item.created_at)}</td>
                  <td>
                    <button className="btn-link" type="button" onClick={() => navigate(panelPath(station, `/detail/${item.id}`))}>
                      {item.voter.name}
                    </button>
                  </td>
                  <td>{item.voter.nim}</td>
                  <td>
                    <CheckinStatus state={item.status} />
                  </td>
                  <td>{dateTimeText(item.approved_at)}</td>
                  <td>{dateTimeText(item.ended_at)}</td>
                  <td>{remark(item)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {loading && <p role="status">Memuat riwayat...</p>}
        {error !== null && (
          <div role="alert">
            <p className="error-text">{panelErrorText(error)}</p>
            <button className="btn-table" type="button" onClick={() => void load(filter, items.length ? before : null)}>
              Coba lagi
            </button>
          </div>
        )}
        {ready && before !== null && (
          <button className="btn-table" type="button" onClick={() => void load(filter, before)}>
            Muat lagi
          </button>
        )}
      </section>
    </PanelScreen>
  )
}

const TPSPanelHistory = (): JSX.Element => <StationGate>{(station) => <History key={station.tpsId} station={station} />}</StationGate>

export default TPSPanelHistory
