import { useParams } from '@/router/compat'
import ActionButtons from '../components/tps-panel/ActionButtons'
import { CheckinStatus, dateTimeText, programText } from '../components/tps-panel/CheckinStatus'
import PanelScreen from '../components/tps-panel/PanelScreen'
import StationGate, { type Station } from '../components/tps-panel/StationGate'
import { useCheckin } from '../hooks/useCheckin'
import { useCheckinActions } from '../hooks/useCheckinActions'
import { panelErrorText } from '../services/tpsPanel'

const Detail = ({ station, id }: { station: Station; id: number }): JSX.Element => {
  const { item, error, refresh } = useCheckin(station, id)
  const actions = useCheckinActions(station, refresh)
  if (!item) {
    return (
      <PanelScreen station={station} title="Detail check-in">
        <section className="status-card">
          <p role="status">{error ? panelErrorText(error) : 'Memuat check-in...'}</p>
        </section>
      </PanelScreen>
    )
  }

  const open = item.status === 'PENDING' || item.status === 'APPROVED'
  const rows: [string, string][] = [
    ['NIM', item.voter.nim],
    ['Prodi, fakultas', programText(item.voter)],
    ['Angkatan', item.voter.cohort_year?.toString() ?? '-'],
    ['Check-in', dateTimeText(item.created_at)],
    ['Disetujui', item.approved_at ? `${dateTimeText(item.approved_at)}${item.approved_by_name ? ` oleh ${item.approved_by_name}` : ''}` : '-'],
    open ? ['Berlaku sampai', dateTimeText(item.expires_at)] : ['Selesai', dateTimeText(item.ended_at)],
  ]
  if (item.rejection_reason) rows.push(['Alasan penolakan', item.rejection_reason])

  return (
    <PanelScreen station={station} title={item.voter.name}>
      <section className="status-card">
        <CheckinStatus state={item.status} />
        <dl className="detail-grid">
          {rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <ActionButtons item={item} actions={actions} />
      </section>
    </PanelScreen>
  )
}

const TPSVoterDetail = (): JSX.Element => {
  const { id } = useParams<{ id: string }>()
  return <StationGate>{(station) => <Detail station={station} id={Number(id) || 0} />}</StationGate>
}

export default TPSVoterDetail
