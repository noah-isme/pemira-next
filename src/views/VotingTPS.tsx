import { Navigate, useNavigate } from '@/router/compat'
import PageHeader from '../components/shared/PageHeader'
import { ConnectionNotice, VisitLoading, wibText } from '../components/tps/VisitNotices'
import { tpsInfoChecklist } from '../data/voting'
import { useSignOut } from '../hooks/useSignOut'
import { loadOnce, useTpsStatus } from '../hooks/useTpsStatus'
import { useVotingSession } from '../hooks/useVotingSession'
import { stepOf, TPS_PATHS, votingEnded, type TpsStatus } from '../services/tpsVoting'
import { openCameraPage } from '../utils/cameraPage'
import '../styles/VotingTPS.css'

/** Why the voter cannot check in now, or null when they can. */
const obstacle = (status: TpsStatus): { title: string; text: string } | null => {
  const { election, voter } = status
  if (!voter.eligible) return { title: 'Anda tidak terdaftar sebagai pemilih', text: 'Hubungi panitia untuk memeriksa data Anda.' }
  if (votingEnded(status)) return { title: 'Voting telah ditutup', text: 'Terima kasih atas partisipasi Anda.' }
  if (!election.voting_open) {
    return { title: 'Voting belum dibuka', text: election.voting_start_at ? `Voting dibuka ${wibText(election.voting_start_at)}.` : 'Coba kembali nanti.' }
  }
  if (!election.tps_enabled) return { title: 'Voting di TPS tidak tersedia', text: 'Pemilihan ini tidak memakai TPS. Silakan memilih secara online.' }
  return null
}

const VotingTPS = (): JSX.Element => {
  const navigate = useNavigate()
  const { mahasiswa } = useVotingSession()
  const signOut = useSignOut()
  const { status, disconnected, deciding, refresh } = useTpsStatus(loadOnce)

  if (!status) return <VisitLoading disconnected={disconnected} deciding={deciding} onRetry={() => void refresh()} />
  const step = stepOf(status)
  if (step) return <Navigate to={step} replace />
  const problem = obstacle(status)

  return (
    <div className="voting-tps-page">
      <PageHeader title="Voting via TPS" user={mahasiswa} onLogout={() => void signOut('/login')} />

      <main className="voting-tps-container">
        <div className="voting-tps-content">
          <div className="tps-header">
            <button className="btn-back" type="button" onClick={() => navigate('/dashboard')}>
              ← Kembali ke Dashboard
            </button>
          </div>

          <div className="tps-intro-card">
            <h1>Voting via TPS</h1>
            <p className="tps-description">
              Check-in di Tempat Pemungutan Suara (TPS): pindai QR yang ditempel di TPS, atau tunjukkan QR Anda ke petugas.
            </p>
            {disconnected && <ConnectionNotice />}

            {problem ? (
              <div className="voting-status-notice warning" role="status">
                <div className="notice-content">
                  <strong>{problem.title}</strong>
                  <p>{problem.text}</p>
                </div>
              </div>
            ) : (
              <>
                <button className="btn-scan-qr" type="button" onClick={() => openCameraPage(TPS_PATHS.scanner)}>
                  Pindai QR TPS
                </button>
                <button className="btn-back" type="button" onClick={() => navigate(TPS_PATHS.dashboardQr)}>
                  Tunjukkan QR saya ke petugas
                </button>
                {status.election.voting_end_at && <p className="tps-description">Voting ditutup {wibText(status.election.voting_end_at)}.</p>}
              </>
            )}
          </div>

          <div className="tps-info-section">
            <h3>Informasi Penting</h3>
            <ul className="tps-info-list">
              {tpsInfoChecklist.map((info) => (
                <li key={info}>
                  <span className="info-icon" aria-hidden="true">
                    ✓
                  </span>
                  {info}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </main>
    </div>
  )
}

export default VotingTPS
