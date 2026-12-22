import { useCallback, useState } from 'react'
import { REJECTION_REASON_MAX } from '../config/tps'
import { usePopup } from '../components/Popup'
import { actOnCheckin, fetchCheckin, panelErrorText, type CheckinAction } from '../services/tpsPanel'
import type { CheckinItem, CheckinState, StationRef } from '../types/tpsPanel'
import { isApiError } from '../utils/apiClient'
import { isUncertain } from '../utils/resilience'

const REACHED: Record<CheckinAction, CheckinState[]> = { approve: ['APPROVED', 'USED'], reject: ['REJECTED'], cancel: ['CANCELLED'] }

/** A remark on a row about an action that did not go through; it belongs to the state the row had. */
type Note = { text: string; at: CheckinState }

/**
 * Approve, reject and cancel. Nothing is changed locally: `refresh` loads the server's state after every action.
 * A colleague who was faster is not an error but a remark on the row, which leaves with the next poll.
 */
export function useCheckinActions(station: StationRef, refresh: () => Promise<unknown>) {
  const { showPopup } = usePopup()
  const [busyId, setBusyId] = useState<number | null>(null)
  const [notes, setNotes] = useState<Record<number, Note>>({})

  const noteOf = useCallback((item: CheckinItem): string | null => (notes[item.id]?.at === item.status ? notes[item.id].text : null), [notes])

  const act = async (item: CheckinItem, action: CheckinAction) => {
    const note = (text: string | null) =>
      setNotes(({ [item.id]: _old, ...others }) => (text ? { ...others, [item.id]: { text, at: item.status } } : others))

    let reason: string | undefined
    if (action === 'reject') {
      const answer = await showPopup({
        title: 'Tolak check-in',
        message: `Alasan menolak ${item.voter.name}? Alasan ini ditampilkan kepada pemilih.`,
        type: 'warning',
        confirmText: 'Tolak check-in',
        cancelText: 'Kembali',
        requiresInput: true,
        inputPlaceholder: 'Alasan penolakan',
      })
      if (typeof answer !== 'string') return
      reason = answer.trim()
      if (!reason || reason.length > REJECTION_REASON_MAX) return note(`Alasan penolakan harus diisi, paling banyak ${REJECTION_REASON_MAX} karakter.`)
    } else if (action === 'cancel') {
      const confirmed = await showPopup({
        title: 'Batalkan check-in',
        message: `Batalkan check-in ${item.voter.name}? Pemilih harus check-in ulang untuk memilih.`,
        type: 'warning',
        confirmText: 'Batalkan check-in',
        cancelText: 'Kembali',
      })
      if (!confirmed) return
    }

    setBusyId(item.id)
    note(null)
    try {
      await actOnCheckin(station, item.id, action, reason)
      await refresh()
    } catch (e) {
      const details = (isApiError(e) ? e.details : null) as { current_status?: CheckinState; acted_by_me?: boolean } | null
      if (isUncertain(e)) {
        // It may have been done: the row shows what the server has.
        note(panelErrorText(e))
        await refresh()
      } else if (details?.current_status && REACHED[action].includes(details.current_status) && (details.acted_by_me || action === 'cancel')) {
        await refresh() // the answer to an earlier attempt was lost
      } else if (details?.current_status === 'CANCELLED') {
        note('Check-in ini sudah dibatalkan.')
      } else if (details?.current_status) {
        const now = await fetchCheckin(station, item.id).catch(() => null)
        note(`Sudah diproses oleh ${now?.approved_by_name ?? 'petugas lain'}.`)
      } else {
        note(panelErrorText(e))
      }
    } finally {
      setBusyId(null)
    }
  }

  return { act, busyId, noteOf }
}

export type CheckinActions = ReturnType<typeof useCheckinActions>
