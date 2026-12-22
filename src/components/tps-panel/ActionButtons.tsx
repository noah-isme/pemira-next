import type { CheckinActions } from '../../hooks/useCheckinActions'
import type { CheckinItem } from '../../types/tpsPanel'

/** What an operator can do with a check-in in its present state, and what became of the last attempt. */
const ActionButtons = ({ item, actions }: { item: CheckinItem; actions: CheckinActions }): JSX.Element | null => {
  const { act, busyId, noteOf } = actions
  const note = noteOf(item)
  const busy = busyId === item.id
  const { name } = item.voter
  return (
    <div className="queue-actions">
      {item.status === 'PENDING' && (
        <>
          <button className="btn-table primary" type="button" aria-label={`Setujui ${name}`} disabled={busy} onClick={() => void act(item, 'approve')}>
            Setujui
          </button>
          <button className="btn-table danger" type="button" aria-label={`Tolak ${name}`} disabled={busy} onClick={() => void act(item, 'reject')}>
            Tolak
          </button>
        </>
      )}
      {item.status === 'APPROVED' && (
        <button className="btn-table danger" type="button" aria-label={`Batalkan ${name}`} disabled={busy} onClick={() => void act(item, 'cancel')}>
          Batalkan
        </button>
      )}
      {note && (
        <p className="error-text" role="status">
          {note}
        </p>
      )}
    </div>
  )
}

export default ActionButtons
