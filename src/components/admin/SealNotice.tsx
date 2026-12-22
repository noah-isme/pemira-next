import { useCallback, useEffect, useState } from 'react'
import { useActiveElection } from '../../hooks/useActiveElection'
import { fetchSealStatus, sealElection, type SealStatus } from '../../services/electionResults'
import { isApiError } from '../../utils/apiClient'
import { usePopup } from '../Popup'
import { useToast } from '../Toast'
import '../../styles/SealNotice.css'

type SealNoticeProps = {
  /** Read the state again when this changes (e.g. after voting was closed). */
  refreshKey?: string
}

const formatTime = (iso: string) => new Date(iso).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })

/** What an admin must know about the seal: votes waiting for it, and anything that went wrong. Silent otherwise. */
const SealNotice = ({ refreshKey }: SealNoticeProps): JSX.Element | null => {
  const { activeElectionId } = useActiveElection()
  const { showPopup } = usePopup()
  const { showToast } = useToast()
  const [status, setStatus] = useState<SealStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [sealing, setSealing] = useState(false)

  const load = useCallback(async () => {
    try {
      const next = await fetchSealStatus(activeElectionId)
      setStatus(next)
      setFailed(false)
    } catch (err) {
      console.error('Failed to load seal status', err)
      setFailed(true)
    }
  }, [activeElectionId])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const handleSeal = async () => {
    const confirmed = await showPopup({
      title: 'Segel Suara Sekarang',
      message: 'Setelah disegel, voting tidak dapat dibuka lagi atau diperpanjang, dan hasil langsung dipublikasikan.',
      type: 'warning',
      confirmText: 'Segel Suara',
      cancelText: 'Batal',
    })
    if (!confirmed) return
    setSealing(true)
    try {
      await sealElection(activeElectionId)
      showToast('Suara berhasil disegel.', 'success')
    } catch (err) {
      showToast(isApiError(err) ? err.message : 'Gagal menyegel suara.', 'error')
    } finally {
      await load()
      setSealing(false)
    }
  }

  if (failed) {
    return (
      <div className="seal-notice" role="status">
        <p>Status penyegelan suara tidak dapat dimuat.</p>
        <button type="button" className="btn-outline" onClick={() => void load()}>
          Coba Lagi
        </button>
      </div>
    )
  }
  if (!status || (!status.alert && status.state !== 'FINALISING')) return null

  return (
    <div className={`seal-notice ${status.alert ? 'seal-notice-alert' : ''}`} role={status.alert ? 'alert' : 'status'}>
      <div>
        {status.alert ? (
          <>
            <strong>Perlu tindakan: masalah pada penyegelan hasil</strong>
            <p>{status.alert.message}</p>
            {status.alert.at && <p>Terjadi: {formatTime(status.alert.at)}</p>}
          </>
        ) : (
          <>
            <strong>Hasil sedang difinalkan</strong>
            <p>
              Voting telah berakhir, tetapi suara belum disegel.
              {status.auto_seal_at && ` Penyegelan otomatis berlaku mulai ${formatTime(status.auto_seal_at)}.`}
            </p>
          </>
        )}
      </div>
      {status.can_seal && (
        <button type="button" className="btn-primary" onClick={() => void handleSeal()} disabled={sealing}>
          {sealing ? 'Menyegel...' : 'Segel Suara Sekarang'}
        </button>
      )}
    </div>
  )
}

export default SealNotice
