import { useState } from 'react'
import { usePopup } from '../components/Popup'
import type { Ending } from '../components/tps/VisitNotices'
import { cancelCheckin, type TpsStatus } from '../services/tpsVoting'
import { isApiError } from '../utils/apiClient'

/**
 * The voter's own "Batalkan", and who a cancelled check-in was cancelled by (`by`). The server does not tell who, so
 * that is only known to a screen that was open when it happened.
 */
export function useCancellation(status: TpsStatus | null, refresh: () => Promise<unknown>) {
  const { showPopup } = usePopup()
  const [cancelledId, setCancelledId] = useState<number | null>(null)
  const [seenOpenId, setSeenOpenId] = useState<number | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const checkin = status?.checkin
  const open = checkin?.status === 'PENDING' || checkin?.status === 'APPROVED'
  if (checkin && open && seenOpenId !== checkin.id) setSeenOpenId(checkin.id)

  const cancel = async () => {
    if (!checkin) return
    const confirmed = await showPopup({
      title: 'Batalkan check-in',
      message: `Batalkan check-in Anda di ${checkin.tps.name}?`,
      type: 'warning',
      confirmText: 'Ya, batalkan',
      cancelText: 'Tidak',
    })
    if (!confirmed) return
    setCancelling(true)
    setFailure(null)
    try {
      await cancelCheckin(checkin.id)
      setCancelledId(checkin.id)
      await refresh()
    } catch (e) {
      // A refusal means the check-in is no longer open: the server's state says what became of it.
      if (isApiError(e) && e.status < 500) await refresh()
      else setFailure('Check-in belum dapat dibatalkan. Periksa koneksi lalu coba lagi.')
    } finally {
      setCancelling(false)
    }
  }

  const by: Ending = checkin && cancelledId === checkin.id ? 'cancelledByMe' : checkin && seenOpenId === checkin.id ? 'cancelledByStation' : 'cancelled'
  return { cancel, cancelling, failure, by }
}
