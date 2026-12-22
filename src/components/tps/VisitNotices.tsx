import { useNavigate } from '@/router/compat'
import { TPS_PATHS, votingEnded, type TpsStatus } from '../../services/tpsVoting'
import { openCameraPage } from '../../utils/cameraPage'
import '../../styles/TPSValidation.css'

/** Texts of docs/tps-flow.md 6.3. */
export const ENDINGS = {
  pendingExpired: {
    title: 'Check-in kedaluwarsa',
    text: 'Permintaan check-in kedaluwarsa (10 menit). Pindai QR TPS lagi atau tunjukkan QR Anda ke petugas.',
    again: true,
  },
  approvedExpired: {
    title: 'Waktu memilih habis',
    text: 'Waktu memilih habis (15 menit). Suara Anda belum tercatat. Minta petugas check-in ulang.',
    again: true,
  },
  closed: { title: 'Voting telah ditutup', text: 'Pemungutan suara telah ditutup. Suara Anda tidak tercatat.', again: false },
  rejected: { title: 'Check-in ditolak petugas', text: '', again: true },
  cancelledByMe: { title: 'Check-in dibatalkan', text: 'Anda membatalkan check-in ini.', again: true },
  cancelledByStation: { title: 'Check-in dibatalkan', text: 'Check-in dibatalkan petugas.', again: true },
  cancelled: { title: 'Check-in dibatalkan', text: 'Check-in ini sudah dibatalkan.', again: true },
} as const

export type Ending = keyof typeof ENDINGS

/** How the last check-in ended, or null while it is open or there is none. */
export const endingOf = (status: TpsStatus, cancelled: Ending): Ending | null => {
  const { checkin } = status
  if (!checkin || status.voter.has_voted) return null
  if (votingEnded(status)) return 'closed'
  if (checkin.status === 'REJECTED') return 'rejected'
  if (checkin.status === 'CANCELLED') return cancelled
  if (checkin.status === 'EXPIRED') return checkin.approved_at ? 'approvedExpired' : 'pendingExpired'
  return null
}

/** Full-screen card for a check-in that is over: what happened and what to do next. */
export const CheckinEnded = ({ ending, reason }: { ending: Ending; reason?: string | null }): JSX.Element => {
  const navigate = useNavigate()
  const { title, text, again } = ENDINGS[ending]
  return (
    <div className="validation-page">
      <div className="validation-container">
        <div className="validation-card error" role="alert">
          <h2>{title}</h2>
          <p className="error-message">{ending === 'rejected' ? `Alasan: ${reason ?? 'tidak disebutkan'}` : text}</p>
          <div className="validation-actions">
            {again ? (
              <>
                <button className="btn-primary" type="button" onClick={() => openCameraPage(TPS_PATHS.scanner)}>
                  Check-in lagi
                </button>
                <button className="btn-secondary" type="button" onClick={() => navigate(TPS_PATHS.dashboardQr)}>
                  Tunjukkan QR saya ke petugas
                </button>
              </>
            ) : (
              <button className="btn-primary" type="button" onClick={() => navigate('/dashboard')}>
                Kembali ke Dashboard
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** A vote was sent and the server cannot say yet whether it is recorded. */
export const CHECKING_VOTE = 'Memeriksa status suara Anda...'

export const ConnectionNotice = (): JSX.Element => (
  <p className="tps-connection-notice" role="status">
    Koneksi terputus, mencoba lagi...
  </p>
)

/** Before the first answer of the server: nothing is known yet, so nothing is offered. */
export const VisitLoading = ({ disconnected, deciding, onRetry }: { disconnected: boolean; deciding: boolean; onRetry: () => void }): JSX.Element => (
  <div className="validation-page">
    <div className="validation-container">
      <div className="validation-card">
        <div className="validation-spinner">
          <div className="spinner" />
        </div>
        <p className="validation-text" role="status">
          {deciding ? CHECKING_VOTE : 'Memuat status Anda...'}
        </p>
        {disconnected && (
          <>
            <ConnectionNotice />
            <button className="btn-primary" type="button" onClick={onRetry}>
              Coba lagi
            </button>
          </>
        )}
      </div>
    </div>
  </div>
)

export const methodText = (method: 'ONLINE' | 'TPS' | null, station?: { name: string } | null): string =>
  method === 'ONLINE' ? 'secara online' : `melalui TPS${station ? ` di ${station.name}` : ''}`

export const wibText = (iso: string | null): string =>
  iso
    ? `${new Date(iso).toLocaleString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })} WIB`
    : '-'
