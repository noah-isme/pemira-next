import type { TPSPanelStore } from '../../hooks/useTPSPanelStore'
import { panelErrorText } from '../../services/tpsPanel'
import type { CheckinItem } from '../../types/tpsPanel'
import ActionButtons from './ActionButtons'
import { CheckinStatus, dateTimeText, programText, timeText } from './CheckinStatus'
import '../../styles/TPSPanel.css'

type StationBoardProps = {
  store: TPSPanelStore
  /** Opens one check-in, where the screen has a page for it. */
  onOpen?: (item: CheckinItem) => void
}

/** Counters, the queue with its actions, the last completed visits and the activity per hour of one station. */
const StationBoard = ({ store, onOpen }: StationBoardProps): JSX.Element => {
  const { queue, summary, visits, timeline, offline, refusal, lastSyncAt, dashboard, actions } = store
  const busiest = Math.max(1, ...timeline.map((p) => Math.max(p.checked_in, p.voted)))
  const name = (item: CheckinItem) =>
    onOpen ? (
      <button className="btn-link" type="button" onClick={() => onOpen(item)}>
        {item.voter.name}
      </button>
    ) : (
      item.voter.name
    )

  return (
    <>
      {offline && (
        <div className="panel-notification warning" role="alert">
          <strong>Koneksi terputus, mencoba lagi...</strong>
          <p>Data terakhir: {lastSyncAt ? timeText(lastSyncAt) : 'belum ada'}. Antrean di bawah mungkin tidak terbaru.</p>
        </div>
      )}
      {refusal !== null && (
        <div className="panel-notification warning" role="alert">
          <strong>{panelErrorText(refusal)}</strong>
        </div>
      )}

      <section className="status-card">
        {dashboard && (
          <p className="status-meta">
            Status TPS: {dashboard.tps.status === 'ACTIVE' ? 'Aktif' : 'Tidak aktif'} · Voting {dateTimeText(dashboard.election.voting_start_at)} sampai{' '}
            {dateTimeText(dashboard.election.voting_end_at)}
          </p>
        )}
        <div className="stats-grid">
          <div className="stats-chip" data-testid="count-pending">
            Menunggu <strong>{summary?.pending ?? '-'}</strong>
          </div>
          <div className="stats-chip" data-testid="count-approved">
            Boleh memilih <strong>{summary?.approved ?? '-'}</strong>
          </div>
          <div className="stats-chip" data-testid="count-used">
            Sudah memilih <strong>{summary?.used ?? '-'}</strong>
          </div>
        </div>
      </section>

      <section className={`status-card ${offline ? 'stale' : ''}`} data-testid="queue">
        <div className="queue-header">
          <h2>
            Antrean {offline && <span className="status-pill dibatalkan">tidak terbaru</span>}
          </h2>
          <div>
            <span className="status-meta">Terakhir diperbarui {timeText(lastSyncAt)} </span>
            <button className="btn-table" type="button" onClick={() => void store.refresh()}>
              Perbarui
            </button>
          </div>
        </div>
        <div className="queue-table-wrapper">
          <table className="queue-table">
            <thead>
              <tr>
                <th>Nama</th>
                <th>NIM</th>
                <th>Prodi</th>
                <th>Status</th>
                <th>Check-in</th>
                <th>Tindakan</th>
              </tr>
            </thead>
            <tbody>
              {!queue?.length && (
                <tr>
                  <td colSpan={6}>
                    <div className="empty-queue">{queue ? 'Tidak ada pemilih yang menunggu.' : 'Memuat antrean...'}</div>
                  </td>
                </tr>
              )}
              {queue?.map((item) => (
                <tr key={item.id}>
                  <td>{name(item)}</td>
                  <td>{item.voter.nim}</td>
                  <td>{programText(item.voter)}</td>
                  <td>
                    <CheckinStatus state={item.status} />
                  </td>
                  <td>{timeText(item.created_at)}</td>
                  <td>
                    <ActionButtons item={item} actions={actions} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="status-card" data-testid="visits">
        <h2>Kunjungan terakhir yang selesai</h2>
        {visits.length === 0 ? (
          <p className="empty-queue">Belum ada kunjungan yang selesai.</p>
        ) : (
          <ul className="station-list">
            {visits.map((item) => (
              <li key={item.id}>
                {name(item)} ({item.voter.nim}) <CheckinStatus state={item.status} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="status-card">
        <h2>Aktivitas per jam</h2>
        {timeline.length === 0 && <p className="empty-queue">Belum ada data aktivitas.</p>}
        <ul className="station-list">
          {timeline.map((p) => (
            <li key={p.hour} className="hour-row">
              <span>{timeText(p.hour).slice(0, 5)}</span>
              <span className="hour-bar" style={{ width: `${(100 * p.checked_in) / busiest}%` }} aria-hidden="true" />
              <span>
                {p.checked_in} check-in, {p.voted} memilih
              </span>
            </li>
          ))}
        </ul>
      </section>
    </>
  )
}

export default StationBoard
